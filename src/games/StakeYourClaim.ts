import { Client } from "@colyseus/core";
import { GameResult, IMiniGame, emptyGameResult } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { scaleTestDelay } from "../online/onlineTiming";

/**
 * Stake Your Claim.
 *
 * Portrait cell grid, split into 4 orthogonally connected territories with
 * unique sizes. Players claim a section. Larger sections pay more, and a
 * shared section pays its full points to every player on it.
 *
 * Grid: 8 columns × 12 rows (96 cells), row-major, row 0 at the top.
 * Minimum section size: 10. Consecutive sorted sizes sit in a per-round gap
 * band that stays close from round 1 through round 4, so the largest
 * territory is hard to judge from the opening round. Round 1 allows gaps of
 * 2–3; round 2 uses a gap of 2; rounds 3 and 4 allow 1–2.
 *
 * Section ids are shuffled. Cell counts, ranks, and points stay server-side
 * until reveal. Picking ends early when every active player has locked a
 * pick, matching Trivia, Math, and Simon Says. Otherwise the pick window
 * runs the full 10 seconds.
 *
 * Tie rule matches Tapping Race, Math, Trivia, Scrabble, Balloon, Cyclone,
 * and Lumber Cut: everyone sharing the highest score wins, and a 0–0 result
 * is not a win. In 2v2 the compared score is the sum of the two teammates
 * (`selectedPlayers` 0+1 vs 2+3). Screen Painting's earliest-id tie-break
 * is not used.
 */

export const STAKE_YOUR_CLAIM = "Stake Your Claim";

/** Columns. Width of the portrait play area. */
export const GRID_COLS = 8;
/** Rows. Height of the portrait play area. 8×12 = 96 cells. */
export const GRID_ROWS = 12;
export const SECTION_COUNT = 4;
/** No territory is smaller than this. The gap bands keep real rounds well above it. */
export const MIN_SECTION_SIZE = 10;

/**
 * Inclusive gap between consecutive section sizes once they are sorted.
 * Round 1 already uses a close band so the opening round is a close call.
 * Later rounds stay close. The listed splits are every legal 96-cell split
 * for that band. A gap of exactly 1 on every step is impossible: no four
 * consecutive integers sum to 96.
 * Round 1: 2–3, splits [21, 23, 25, 27] and [20, 23, 25, 28].
 * Round 2: 2–2, split [21, 23, 25, 27].
 * Round 3: 1–2, splits [22, 23, 25, 26] and [21, 23, 25, 27].
 * Round 4: 1–2, splits [22, 23, 25, 26] and [21, 23, 25, 27].
 */
export const ROUND_GAP_BANDS: readonly { readonly round: number; readonly minGap: number; readonly maxGap: number }[] = [
  { round: 1, minGap: 2, maxGap: 3 },
  { round: 2, minGap: 2, maxGap: 2 },
  { round: 3, minGap: 1, maxGap: 2 },
  { round: 4, minGap: 1, maxGap: 2 },
];

export interface GapBand {
  round: number;
  minGap: number;
  maxGap: number;
}

export const ROUND_COUNT = 4;
/** "ROUND X/4" over the grid before claims open. */
export const INTRO_MS = 2000;
export const PICK_SECONDS = 10;
/** How long the scored board stays up before the next round. */
export const REVEAL_MS = 5000;

/** Index 0 is the largest section. */
export const RANK_POINTS = [5, 3, 2, 1] as const;

const CELL_COUNT = GRID_COLS * GRID_ROWS;
/** Room clock held here during intro and reveal so a 1s lobby tick cannot end the match. */
const CLOCK_HOLD_SECONDS = 1;

export interface SectionScore {
  /** Shuffled id in 0..3. Not ordered by size. */
  id: number;
  cellCount: number;
  /** 1 = largest, 4 = smallest. */
  rank: number;
  /** 5, 3, 2, or 1. */
  points: number;
}

export interface ClaimLayout {
  cols: number;
  rows: number;
  /** Row-major section ids. Length `cols * rows`. Each value is 0..3. */
  cells: number[];
  /** Cell count indexed by section id. Never copied into client state before reveal. */
  sizes: number[];
}

type Phase = "intro" | "picking" | "reveal" | "gameover";

const runIds = new WeakMap<LobbyState, string>();

function armTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(callback, scaleTestDelay(ms));
  detach(handle);
  return handle;
}

function armInterval(callback: () => void, ms: number): ReturnType<typeof setInterval> {
  const handle = setInterval(callback, scaleTestDelay(ms));
  detach(handle);
  return handle;
}

function detach(handle: { unref?: () => void } | null | undefined): void {
  if (handle && typeof handle.unref === "function") handle.unref();
}

function neighborIndexes(cell: number): number[] {
  const row = Math.floor(cell / GRID_COLS);
  const col = cell % GRID_COLS;
  const out: number[] = [];
  if (row > 0) out.push(cell - GRID_COLS);
  if (row + 1 < GRID_ROWS) out.push(cell + GRID_COLS);
  if (col > 0) out.push(cell - 1);
  if (col + 1 < GRID_COLS) out.push(cell + 1);
  return out;
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy;
}

function isConnected(cells: ReadonlySet<number>): boolean {
  if (cells.size === 0) return true;
  const start = cells.values().next().value;
  if (start === undefined) return true;
  const seen = new Set<number>([start]);
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const neighbors = neighborIndexes(current);
    for (let i = 0; i < neighbors.length; i++) {
      const next = neighbors[i];
      if (cells.has(next) && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen.size === cells.size;
}

function neighborCount(cell: number, group: ReadonlySet<number>): number {
  const neighbors = neighborIndexes(cell);
  let count = 0;
  for (let i = 0; i < neighbors.length; i++) {
    if (group.has(neighbors[i])) count++;
  }
  return count;
}

/** Same geometry under any section-id permutation. */
export function canonicalLayout(cells: readonly number[]): string {
  const labels = new Map<number, number>();
  let next = 0;
  let encoded = "";
  for (let i = 0; i < cells.length; i++) {
    const id = cells[i];
    let label = labels.get(id);
    if (label === undefined) {
      label = next++;
      labels.set(id, label);
    }
    if (i > 0) encoded += ",";
    encoded += label;
  }
  return encoded;
}

export function gapBandForRound(round: number): GapBand {
  const band = ROUND_GAP_BANDS[round - 1];
  if (band) return band;
  return ROUND_GAP_BANDS[0];
}

function sizeTuples(band: GapBand): number[][] {
  const tuples: number[][] = [];
  for (let smallest = MIN_SECTION_SIZE; smallest <= CELL_COUNT; smallest++) {
    for (let second = smallest + band.minGap; second <= smallest + band.maxGap; second++) {
      for (let third = second + band.minGap; third <= second + band.maxGap; third++) {
        const largest = CELL_COUNT - (smallest + second + third);
        const gap = largest - third;
        if (gap >= band.minGap && gap <= band.maxGap) tuples.push([smallest, second, third, largest]);
      }
    }
  }
  return tuples;
}

const TUPLES_BY_ROUND: number[][][] = ROUND_GAP_BANDS.map((band) => {
  const tuples = sizeTuples(band);
  if (tuples.length === 0) {
    throw new Error(`Stake Your Claim round ${band.round} has no legal size split`);
  }
  return tuples;
});

/**
 * Problems that make a layout illegal. Empty means the layout is playable:
 * 4 orthogonally connected sections, unique sizes, minimum size, the round's
 * gap band, and every cell assigned exactly once.
 * `round` selects the band. It defaults to round 1.
 */
export function layoutProblems(layout: ClaimLayout, round = 1): string[] {
  const problems: string[] = [];
  if (layout.cols !== GRID_COLS || layout.rows !== GRID_ROWS) problems.push("dimensions");
  if (layout.cells.length !== CELL_COUNT) problems.push("coverage");
  if (layout.sizes.length !== SECTION_COUNT) problems.push("section-count");

  const counts = [0, 0, 0, 0];
  const members: Array<Set<number>> = [new Set(), new Set(), new Set(), new Set()];
  for (let i = 0; i < layout.cells.length; i++) {
    const id = layout.cells[i];
    if (id !== 0 && id !== 1 && id !== 2 && id !== 3) {
      problems.push("section-id");
      return problems;
    }
    counts[id]++;
    members[id].add(i);
  }

  for (let id = 0; id < SECTION_COUNT; id++) {
    if (counts[id] !== layout.sizes[id]) problems.push(`size-mismatch-${id}`);
    if (counts[id] < MIN_SECTION_SIZE) problems.push(`min-size-${id}`);
    if (!isConnected(members[id])) problems.push(`disconnected-${id}`);
  }

  const sorted = counts.slice().sort((a, b) => a - b);
  const unique = new Set(sorted);
  if (unique.size !== SECTION_COUNT) problems.push("unique-sizes");
  const band = gapBandForRound(round);
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i] - sorted[i - 1];
    if (gap < band.minGap || gap > band.maxGap) problems.push("size-gap");
  }
  if (counts[0] + counts[1] + counts[2] + counts[3] !== CELL_COUNT) problems.push("orphans");
  return problems;
}

export function rankSections(sizes: readonly number[]): SectionScore[] {
  const order = sizes.map((cellCount, id) => ({ id, cellCount }));
  order.sort((a, b) => b.cellCount - a.cellCount || a.id - b.id);
  return order.map((entry, index) => ({
    id: entry.id,
    cellCount: entry.cellCount,
    rank: index + 1,
    points: RANK_POINTS[index] ?? 0,
  }));
}

function boundaryCells(region: readonly number[]): number[] {
  const member = new Set(region);
  const edge: number[] = [];
  for (let i = 0; i < region.length; i++) {
    const cell = region[i];
    const neighbors = neighborIndexes(cell);
    if (neighbors.length < 4 || neighbors.some((next) => !member.has(next))) edge.push(cell);
  }
  return edge;
}

/**
 * Grow a connected blob of `size` cells from the edge of `region`.
 * The complement stays connected so later sections cannot be orphaned.
 */
function carve(region: number[], size: number, rng: () => number): Set<number> | null {
  if (size < 1 || size >= region.length) return null;
  const member = new Set(region);
  const seeds = shuffle(boundaryCells(region), rng);
  const seedLimit = Math.min(seeds.length, 8);
  for (let s = 0; s < seedLimit; s++) {
    const carved = grow(seeds[s], member, size, rng);
    if (carved) return carved;
  }
  return null;
}

function grow(seed: number, region: ReadonlySet<number>, size: number, rng: () => number): Set<number> | null {
  const subset = new Set<number>([seed]);
  const rest = new Set(region);
  rest.delete(seed);
  if (!isConnected(rest)) return null;

  while (subset.size < size) {
    const frontier: number[] = [];
    rest.forEach((cell) => {
      if (neighborCount(cell, subset) > 0) frontier.push(cell);
    });
    if (frontier.length === 0) return null;

    const valid = validFrontier(frontier, rest, rng);
    if (valid.length === 0) return null;
    let best = -1;
    for (let i = 0; i < valid.length; i++) {
      best = Math.max(best, neighborCount(valid[i], subset));
    }
    const compact = rng() < 0.85 ? valid.filter((cell) => neighborCount(cell, subset) === best) : valid;
    const choice = compact[Math.floor(rng() * compact.length)];
    subset.add(choice);
    rest.delete(choice);
  }

  if (!isConnected(subset) || !isConnected(rest)) return null;
  return subset;
}

function validFrontier(frontier: number[], rest: Set<number>, rng: () => number): number[] {
  const sample = shuffle(frontier, rng).slice(0, 12);
  const valid: number[] = [];
  for (let i = 0; i < sample.length; i++) {
    if (keepsRestConnected(sample[i], rest)) valid.push(sample[i]);
  }
  if (valid.length > 0) return valid;
  for (let i = 0; i < frontier.length; i++) {
    if (keepsRestConnected(frontier[i], rest)) return [frontier[i]];
  }
  return [];
}

function keepsRestConnected(cell: number, rest: Set<number>): boolean {
  rest.delete(cell);
  const ok = isConnected(rest);
  rest.add(cell);
  return ok;
}

function tryGrow(rng: () => number, round: number): ClaimLayout | null {
  const tuples = TUPLES_BY_ROUND[round - 1] ?? TUPLES_BY_ROUND[0];
  const sizes = shuffle(tuples[Math.floor(rng() * tuples.length)], rng);
  const order = shuffle([0, 1, 2, 3], rng);
  let region: number[] = [];
  for (let cell = 0; cell < CELL_COUNT; cell++) region.push(cell);
  const cells = new Array<number>(CELL_COUNT).fill(-1);

  for (let step = 0; step < SECTION_COUNT - 1; step++) {
    const id = order[step];
    const carved = carve(region, sizes[id], rng);
    if (!carved) return null;
    carved.forEach((cell) => {
      cells[cell] = id;
    });
    region = region.filter((cell) => !carved.has(cell));
  }

  const last = order[SECTION_COUNT - 1];
  if (region.length !== sizes[last]) return null;
  for (let i = 0; i < region.length; i++) cells[region[i]] = last;

  const layout = { cols: GRID_COLS, rows: GRID_ROWS, cells, sizes };
  if (layoutProblems(layout, round).length > 0) return null;
  return layout;
}

function snakeOrder(horizontal: boolean, flipMajor: boolean, flipMinor: boolean): number[] {
  const order: number[] = [];
  if (horizontal) {
    const rows: number[] = [];
    for (let row = 0; row < GRID_ROWS; row++) rows.push(row);
    if (flipMajor) rows.reverse();
    for (let i = 0; i < rows.length; i++) {
      const cols: number[] = [];
      for (let col = 0; col < GRID_COLS; col++) cols.push(col);
      if ((i % 2 === 1) !== flipMinor) cols.reverse();
      for (let c = 0; c < cols.length; c++) order.push(rows[i] * GRID_COLS + cols[c]);
    }
    return order;
  }

  const cols: number[] = [];
  for (let col = 0; col < GRID_COLS; col++) cols.push(col);
  if (flipMajor) cols.reverse();
  for (let i = 0; i < cols.length; i++) {
    const rows: number[] = [];
    for (let row = 0; row < GRID_ROWS; row++) rows.push(row);
    if ((i % 2 === 1) !== flipMinor) rows.reverse();
    for (let r = 0; r < rows.length; r++) order.push(rows[r] * GRID_COLS + cols[i]);
  }
  return order;
}

/** Exact-size serpentine partition used only when random growth does not land. */
function snakeFallback(rng: () => number, previousCanonical: string | null, round: number): ClaimLayout {
  const tuples = TUPLES_BY_ROUND[round - 1] ?? TUPLES_BY_ROUND[0];
  const sizes = shuffle(tuples[Math.floor(rng() * tuples.length)], rng);
  const variants: Array<[boolean, boolean, boolean]> = [
    [true, false, false],
    [true, true, false],
    [true, false, true],
    [true, true, true],
    [false, false, false],
    [false, true, false],
    [false, false, true],
    [false, true, true],
  ];
  let fallback: ClaimLayout | null = null;
  for (let v = 0; v < variants.length; v++) {
    const [horizontal, flipMajor, flipMinor] = variants[v];
    const order = snakeOrder(horizontal, flipMajor, flipMinor);
    const cells = new Array<number>(CELL_COUNT).fill(0);
    let cursor = 0;
    for (let id = 0; id < SECTION_COUNT; id++) {
      for (let n = 0; n < sizes[id]; n++) {
        cells[order[cursor]] = id;
        cursor++;
      }
    }
    const layout = { cols: GRID_COLS, rows: GRID_ROWS, cells, sizes: sizes.slice() };
    if (layoutProblems(layout, round).length > 0) continue;
    fallback = layout;
    if (canonicalLayout(layout.cells) !== previousCanonical) return layout;
  }
  if (fallback) return fallback;
  throw new Error("Stake Your Claim could not build a layout");
}

/**
 * New 8×12 layout. Section ids are a shuffled assignment of the size tuple,
 * so id order is not size order. `previousCanonical` is rejected so two
 * rounds never share a geometry, including under a relabeling of ids.
 */
export function generateClaimLayout(
  rng: () => number = Math.random,
  previousCanonical: string | null = null,
  round = 1,
): ClaimLayout {
  const safeRound = gapBandForRound(round).round;
  for (let attempt = 0; attempt < 40; attempt++) {
    const layout = tryGrow(rng, safeRound);
    if (!layout) continue;
    if (canonicalLayout(layout.cells) === previousCanonical) continue;
    return layout;
  }
  return snakeFallback(rng, previousCanonical, safeRound);
}

interface PublicPayload {
  game: typeof STAKE_YOUR_CLAIM;
  phase: Phase;
  round: number;
  rounds: number;
  cols: number;
  rows: number;
  cells: number[];
  yourPick: number | null;
  scores: Record<string, number>;
  sections?: SectionScore[];
  picks?: Record<string, number | null>;
  roundPoints?: Record<string, number>;
}

export class StakeYourClaim implements IMiniGame {
  private runId = "";
  private stopped = false;
  private phase: Phase = "intro";
  private round = 1;
  private layout: ClaimLayout = { cols: GRID_COLS, rows: GRID_ROWS, cells: [], sizes: [] };
  private sectionInfo: SectionScore[] = [];
  private previousCanonical: string | null = null;
  private picks = new Map<string, number>();
  /** Left during this round. Their claim is dropped and the round pays them 0. */
  private forfeited = new Set<string>();
  private roundScored = false;
  private roundPoints: Record<string, number> = {};
  private displayedTimer = CLOCK_HOLD_SECONDS;
  private phaseToken = 0;
  private phaseTimer: ReturnType<typeof setTimeout> | null = null;
  private pickGeneration = 0;
  private pickInterval: ReturnType<typeof setInterval> | null = null;
  private pickEndTimer: ReturnType<typeof setTimeout> | null = null;

  onInit(state: LobbyState): void {
    this.stopped = false;
    this.runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    runIds.set(state, this.runId);
    this.stopTimers();
    this.previousCanonical = null;
    state.selectedPlayers.forEach((id) => {
      const player = state.players.get(id);
      if (player) player.gameScore = 0;
    });
    this.startRound(state, 1);
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (!message || message.action !== "pick") return;
    if (!this.live(state) || this.phase !== "picking") return;

    const id = client.sessionId;
    if (!state.selectedPlayers.includes(id)) return;
    const player = state.players.get(id);
    if (!player || !player.isConnected) return;
    if (this.forfeited.has(id)) return;
    // A tap is final. A second pick in the same round is ignored.
    if (this.picks.has(id)) return;

    const sectionId = message.sectionId;
    if (typeof sectionId !== "number" || !Number.isInteger(sectionId)) return;
    if (sectionId < 0 || sectionId >= SECTION_COUNT) return;

    this.picks.set(id, sectionId);
    this.writePlayer(state, id);
    if (this.everyonePicked(state)) this.enterReveal(state);
  }

  onTick(state: LobbyState): void {
    if (this.stopped) return;
    if (!this.owns(state)) return;
    if (state.phase !== "playing") return;
    if (this.phase === "gameover") return;
    // Lobby decrements `timer` once a second before this runs. Put back the
    // phase clock so intro, picking, and reveal cannot expire the match.
    state.timer = this.displayedTimer;
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    if (!this.owns(state)) return;
    if (this.phase === "reveal" || this.phase === "gameover") return;
    this.forfeited.add(sessionId);
    this.picks.delete(sessionId);
    if (state.players.has(sessionId) && state.selectedPlayers.includes(sessionId)) {
      this.writePlayer(state, sessionId);
    }
    if (this.phase === "picking" && this.everyonePicked(state)) this.enterReveal(state);
  }

  /**
   * Same seat refresh as Simon Says: the live round is written onto the
   * player who just connected. During picking that copy contains only their
   * own claim. A round they already left stays forfeited.
   */
  onPlayerReconnect(sessionId: string, state: LobbyState): void {
    if (!this.owns(state)) return;
    if (state.phase !== "playing") return;
    if (!state.players.has(sessionId)) return;
    this.writePlayer(state, sessionId);
  }

  onEnd(state: LobbyState): GameResult {
    if (!this.roundScored) this.scoreRound(state);
    if (this.phase !== "gameover") {
      this.phase = "gameover";
      this.writeAll(state);
    }
    this.release(state);

    const ids = state.selectedPlayers
      .toArray()
      .filter((id) => state.players.has(id) && state.players.get(id)?.isConnected);
    if (ids.length === 0) return emptyGameResult();

    const scoreOf = (id: string) => state.players.get(id)?.gameScore || 0;
    const is2v2 = state.currentGameType === "2v2" && ids.length === 4;
    let winners: string[] = [];
    let tiedIds: string[] = [];

    if (is2v2) {
      const team1 = scoreOf(ids[0]) + scoreOf(ids[1]);
      const team2 = scoreOf(ids[2]) + scoreOf(ids[3]);
      if (team1 >= team2 && team1 > 0) winners.push(ids[0], ids[1]);
      if (team2 >= team1 && team2 > 0) winners.push(ids[2], ids[3]);
      if (team1 === team2 && team1 > 0) tiedIds = [...winners];
    } else {
      let maxScore = 0;
      ids.forEach((id) => {
        const score = scoreOf(id);
        if (score > maxScore) maxScore = score;
      });
      if (maxScore > 0) {
        ids.forEach((id) => {
          if (scoreOf(id) === maxScore) winners.push(id);
        });
      }
      if (winners.length > 1) tiedIds = [...winners];
    }

    state.lastWinners.clear();
    state.lastLosers.clear();
    winners.forEach((id) => state.lastWinners.push(id));
    ids.forEach((id) => {
      if (!winners.includes(id)) state.lastLosers.push(id);
    });

    const team1 = is2v2 ? scoreOf(ids[0]) + scoreOf(ids[1]) : 0;
    const team2 = is2v2 ? scoreOf(ids[2]) + scoreOf(ids[3]) : 0;
    const leaderboard = ids.map((id) => {
      const player = state.players.get(id);
      const individual = scoreOf(id);
      let scoreValue = individual;
      let scoreLabel = `${individual} Points`;
      if (is2v2) {
        const onTeam1 = id === ids[0] || id === ids[1];
        scoreValue = onTeam1 ? team1 : team2;
        scoreLabel = `${scoreValue} Team Points (${individual} Individually)`;
      }
      return {
        playerId: id,
        playerName: player?.name || "Unknown",
        scoreValue,
        scoreLabel,
        isWinner: winners.includes(id),
      };
    }).sort((a, b) => b.scoreValue - a.scoreValue);

    state.lastGameResult = JSON.stringify({
      type: "leaderboard",
      title: "Stake Your Claim",
      leaderboard,
    });

    const actionScores: Record<string, number> = {};
    ids.forEach((id) => {
      actionScores[id] = scoreOf(id);
    });

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
      actionScores,
    };
  }

  private startRound(state: LobbyState, round: number): void {
    this.round = round;
    this.picks.clear();
    this.forfeited.clear();
    this.roundScored = false;
    this.roundPoints = {};
    this.layout = generateClaimLayout(Math.random, this.previousCanonical, round);
    this.previousCanonical = canonicalLayout(this.layout.cells);
    this.sectionInfo = rankSections(this.layout.sizes);
    this.phase = "intro";
    this.displayedTimer = CLOCK_HOLD_SECONDS;
    state.timer = CLOCK_HOLD_SECONDS;
    this.writeAll(state);
    this.armPhase(INTRO_MS, () => this.enterPicking(state));
  }

  private enterPicking(state: LobbyState): void {
    if (this.stopped || this.phase !== "intro") return;
    if (!this.owns(state) || state.phase !== "playing") return;
    this.phase = "picking";
    this.displayedTimer = PICK_SECONDS;
    state.timer = PICK_SECONDS;
    this.writeAll(state);
    if (this.everyonePicked(state)) {
      this.enterReveal(state);
      return;
    }
    this.armPickClock(state);
  }

  private enterReveal(state: LobbyState): void {
    if (this.stopped || this.phase !== "picking") return;
    if (!this.owns(state) || state.phase !== "playing") return;
    this.clearPickClock();
    this.scoreRound(state);
    this.phase = "reveal";
    this.displayedTimer = CLOCK_HOLD_SECONDS;
    state.timer = CLOCK_HOLD_SECONDS;
    this.writeAll(state);
    this.armPhase(REVEAL_MS, () => this.advance(state));
  }

  private advance(state: LobbyState): void {
    if (this.stopped || this.phase !== "reveal") return;
    if (!this.owns(state) || state.phase !== "playing") return;
    if (this.round >= ROUND_COUNT) {
      this.enterGameOver(state);
      return;
    }
    this.startRound(state, this.round + 1);
  }

  private enterGameOver(state: LobbyState): void {
    this.phase = "gameover";
    this.writeAll(state);
    this.release(state);
  }

  private scoreRound(state: LobbyState): void {
    if (this.roundScored) return;
    this.roundScored = true;
    const pointsBySection = new Map<number, number>();
    for (let i = 0; i < this.sectionInfo.length; i++) {
      pointsBySection.set(this.sectionInfo[i].id, this.sectionInfo[i].points);
    }
    this.roundPoints = {};
    state.selectedPlayers.forEach((id) => {
      const forfeited = this.forfeited.has(id);
      const pick = this.picks.get(id);
      const gained = !forfeited && pick !== undefined ? pointsBySection.get(pick) ?? 0 : 0;
      this.roundPoints[id] = gained;
      const player = state.players.get(id);
      if (player) player.gameScore = (player.gameScore || 0) + gained;
    });
  }

  private everyonePicked(state: LobbyState): boolean {
    const active = this.activeIds(state);
    if (active.length === 0) return true;
    return active.every((id) => this.picks.has(id));
  }

  private activeIds(state: LobbyState): string[] {
    return state.selectedPlayers.toArray().filter((id) => {
      const player = state.players.get(id);
      return !!player && player.isConnected && !this.forfeited.has(id);
    });
  }

  private payloadFor(state: LobbyState, playerId: string): PublicPayload {
    const reveal = this.phase === "reveal" || this.phase === "gameover";
    const pick = this.forfeited.has(playerId) ? undefined : this.picks.get(playerId);
    const payload: PublicPayload = {
      game: STAKE_YOUR_CLAIM,
      phase: this.phase,
      round: this.round,
      rounds: ROUND_COUNT,
      cols: GRID_COLS,
      rows: GRID_ROWS,
      cells: this.layout.cells.slice(),
      yourPick: pick === undefined ? null : pick,
      scores: {},
    };
    state.selectedPlayers.forEach((id) => {
      payload.scores[id] = state.players.get(id)?.gameScore || 0;
    });
    if (reveal) {
      payload.sections = this.sectionInfo.map((section) => ({ ...section }));
      const picks: Record<string, number | null> = {};
      state.selectedPlayers.forEach((id) => {
        const claimed = this.forfeited.has(id) ? undefined : this.picks.get(id);
        picks[id] = claimed === undefined ? null : claimed;
      });
      payload.picks = picks;
      payload.roundPoints = { ...this.roundPoints };
    }
    return payload;
  }

  private writePlayer(state: LobbyState, playerId: string): void {
    const player = state.players.get(playerId);
    if (!player) return;
    player.gameData = JSON.stringify(this.payloadFor(state, playerId));
  }

  private writeAll(state: LobbyState): void {
    state.selectedPlayers.forEach((id) => this.writePlayer(state, id));
  }

  private armPhase(ms: number, next: () => void): void {
    this.phaseToken += 1;
    const token = this.phaseToken;
    if (this.phaseTimer) clearTimeout(this.phaseTimer);
    this.phaseTimer = armTimeout(() => {
      if (token !== this.phaseToken || this.stopped) return;
      next();
    }, ms);
  }

  private armPickClock(state: LobbyState): void {
    this.clearPickClock();
    const generation = this.pickGeneration;
    this.pickInterval = armInterval(() => {
      if (generation !== this.pickGeneration || this.stopped) return;
      if (this.phase !== "picking") return;
      const next = this.displayedTimer - 1;
      if (next <= 0) return;
      this.displayedTimer = next;
      state.timer = next;
    }, 1000);
    this.pickEndTimer = armTimeout(() => {
      if (generation !== this.pickGeneration || this.stopped) return;
      this.enterReveal(state);
    }, PICK_SECONDS * 1000);
  }

  private clearPickClock(): void {
    this.pickGeneration += 1;
    if (this.pickInterval) {
      clearInterval(this.pickInterval);
      this.pickInterval = null;
    }
    if (this.pickEndTimer) {
      clearTimeout(this.pickEndTimer);
      this.pickEndTimer = null;
    }
  }

  private stopTimers(): void {
    this.phaseToken += 1;
    if (this.phaseTimer) {
      clearTimeout(this.phaseTimer);
      this.phaseTimer = null;
    }
    this.clearPickClock();
  }

  private release(state: LobbyState): void {
    this.stopped = true;
    this.stopTimers();
    this.displayedTimer = 0;
    state.timer = 0;
  }

  private owns(state: LobbyState): boolean {
    return runIds.get(state) === this.runId && state.currentCategory === STAKE_YOUR_CLAIM;
  }

  private live(state: LobbyState): boolean {
    if (this.stopped) return false;
    if (!this.owns(state)) return false;
    return state.phase === "playing";
  }
}
