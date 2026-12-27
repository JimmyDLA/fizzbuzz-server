import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Client } from "@colyseus/core";
import {
  GRID_COLS,
  GRID_ROWS,
  INTRO_MS,
  MIN_SECTION_SIZE,
  PICK_SECONDS,
  RANK_POINTS,
  REVEAL_MS,
  ROUND_COUNT,
  ROUND_GAP_BANDS,
  SECTION_COUNT,
  STAKE_YOUR_CLAIM,
  StakeYourClaim,
  canonicalLayout,
  generateClaimLayout,
  layoutProblems,
  rankSections,
} from "../src/games/StakeYourClaim";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { LobbyState, Player } from "../src/rooms/schema/LobbyState";
import { client, finish, makeState, player } from "./helpers";

const CELL_COUNT = GRID_COLS * GRID_ROWS;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function neighbors(cell: number): number[] {
  const row = Math.floor(cell / GRID_COLS);
  const col = cell % GRID_COLS;
  const out: number[] = [];
  if (row > 0) out.push(cell - GRID_COLS);
  if (row + 1 < GRID_ROWS) out.push(cell + GRID_COLS);
  if (col > 0) out.push(cell - 1);
  if (col + 1 < GRID_COLS) out.push(cell + 1);
  return out;
}

function componentCount(cells: readonly number[], id: number): number {
  const member = new Set<number>();
  for (let i = 0; i < cells.length; i++) if (cells[i] === id) member.add(i);
  if (member.size === 0) return 0;
  const start = member.values().next().value;
  if (start === undefined) return 0;
  const seen = new Set<number>([start]);
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const next = neighbors(queue[head]);
    for (let i = 0; i < next.length; i++) {
      if (member.has(next[i]) && !seen.has(next[i])) {
        seen.add(next[i]);
        queue.push(next[i]);
      }
    }
  }
  return seen.size === member.size ? 1 : 2;
}

function seat(ids: Array<{ id: string; name: string }>, type: string): LobbyState {
  return makeState({
    type,
    category: STAKE_YOUR_CLAIM,
    players: ids.map((entry) => ({ ...entry, score: 5 })),
  });
}

function pair(): LobbyState {
  return seat([
    { id: "a", name: "Ada" },
    { id: "b", name: "Bea" },
  ], "BR");
}

function read(state: LobbyState, id = state.selectedPlayers[0]): any {
  return JSON.parse(player(state, id).gameData);
}

function phaseOf(state: LobbyState, id = state.selectedPlayers[0]): string {
  return read(state, id).phase;
}

/** Points a section pays, counted from the cell map the way a reveal must. */
function pointsFromCells(cells: readonly number[], sectionId: number): number {
  const sizes = [0, 0, 0, 0];
  for (let i = 0; i < cells.length; i++) sizes[cells[i]]++;
  const larger = sizes.filter((size) => size > sizes[sectionId]).length;
  return RANK_POINTS[larger];
}

function openPicking(state: LobbyState): void {
  assert.equal(phaseOf(state), "intro");
  mock.timers.tick(INTRO_MS);
  assert.equal(phaseOf(state), "picking");
  assert.equal(state.timer, PICK_SECONDS);
}

function lockPicking(state: LobbyState): void {
  mock.timers.tick(PICK_SECONDS * 1000);
  assert.equal(phaseOf(state), "reveal");
}

describe("Stake Your Claim layouts", () => {
  it("builds 4 connected sections that cover the grid with unique, separated sizes", () => {
    const rng = mulberry32(7);
    let previous: string | null = null;
    const largestIds: number[] = [];

    for (let n = 0; n < 30; n++) {
      const layout = generateClaimLayout(rng, previous);
      assert.deepEqual(layoutProblems(layout), []);
      assert.equal(layout.cols, GRID_COLS);
      assert.equal(layout.rows, GRID_ROWS);
      assert.equal(layout.cells.length, CELL_COUNT);
      assert.equal(layout.sizes.length, SECTION_COUNT);

      const counts = [0, 0, 0, 0];
      for (let i = 0; i < layout.cells.length; i++) {
        const id = layout.cells[i];
        assert.ok(id === 0 || id === 1 || id === 2 || id === 3);
        counts[id]++;
      }
      assert.equal(counts[0] + counts[1] + counts[2] + counts[3], CELL_COUNT);
      assert.deepEqual(counts, layout.sizes);

      for (let id = 0; id < SECTION_COUNT; id++) {
        assert.equal(componentCount(layout.cells, id), 1, `section ${id} is one 4-connected piece`);
        assert.ok(counts[id] >= MIN_SECTION_SIZE);
      }

      const sorted = counts.slice().sort((a, b) => a - b);
      assert.equal(new Set(sorted).size, SECTION_COUNT);
      const opening = ROUND_GAP_BANDS[0];
      for (let i = 1; i < sorted.length; i++) {
        const gap = sorted[i] - sorted[i - 1];
        assert.ok(gap >= opening.minGap && gap <= opening.maxGap);
      }

      const canon = canonicalLayout(layout.cells);
      assert.notEqual(canon, previous);
      previous = canon;

      let largest = 0;
      for (let id = 1; id < counts.length; id++) if (counts[id] > counts[largest]) largest = id;
      largestIds.push(largest);

      const ranked = rankSections(layout.sizes);
      assert.deepEqual(ranked.map((section) => section.points), [5, 3, 2, 1]);
      assert.deepEqual(ranked.map((section) => section.rank), [1, 2, 3, 4]);
      const bySize = ranked.map((section) => section.cellCount);
      assert.deepEqual(bySize, bySize.slice().sort((a, b) => b - a));
    }

    // Shuffled ids: the biggest territory is not glued to section 0.
    assert.ok(new Set(largestIds).size > 1);
  });

  it("keeps every round inside a close gap band and generates valid 96-cell splits", () => {
    assert.deepEqual(ROUND_GAP_BANDS, [
      { round: 1, minGap: 2, maxGap: 3 },
      { round: 2, minGap: 2, maxGap: 2 },
      { round: 3, minGap: 1, maxGap: 2 },
      { round: 4, minGap: 1, maxGap: 2 },
    ]);

    const legalSplits: Record<number, readonly (readonly number[])[]> = {
      1: [[20, 23, 25, 28], [21, 23, 25, 27]],
      2: [[21, 23, 25, 27]],
      3: [[21, 23, 25, 27], [22, 23, 25, 26]],
      4: [[21, 23, 25, 27], [22, 23, 25, 26]],
    };

    for (const band of ROUND_GAP_BANDS) {
      const allowed = legalSplits[band.round].map((split) => split.join(","));
      const rng = mulberry32(400 + band.round);
      let previous: string | null = null;
      for (let n = 0; n < 24; n++) {
        const layout = generateClaimLayout(rng, previous, band.round);
        assert.deepEqual(layoutProblems(layout, band.round), [], `round ${band.round} layout`);
        const sorted = layout.sizes.slice().sort((a, b) => a - b);
        assert.equal(new Set(sorted).size, SECTION_COUNT);
        assert.equal(sorted.reduce((sum, size) => sum + size, 0), CELL_COUNT);
        assert.ok(
          allowed.includes(sorted.join(",")),
          `round ${band.round} split ${sorted.join(",")} is not a legal 96-cell split`,
        );
        for (const size of sorted) assert.ok(size >= MIN_SECTION_SIZE);
        for (let id = 0; id < SECTION_COUNT; id++) {
          assert.equal(componentCount(layout.cells, id), 1);
        }
        for (let i = 1; i < sorted.length; i++) {
          const gap = sorted[i] - sorted[i - 1];
          assert.ok(
            gap >= band.minGap && gap <= band.maxGap,
            `round ${band.round} gap ${gap} outside ${band.minGap}-${band.maxGap}`,
          );
        }
        const canon = canonicalLayout(layout.cells);
        assert.notEqual(canon, previous);
        previous = canon;
      }
    }
  });

  it("does not repeat the same geometry back to back, even if ids are relabeled", () => {
    const rng = mulberry32(99);
    let previous: string | null = null;
    const seen = new Set<string>();
    for (let n = 0; n < 12; n++) {
      const layout = generateClaimLayout(rng, previous);
      const canon = canonicalLayout(layout.cells);
      assert.notEqual(canon, previous);
      // A pure id shuffle of the previous grid must also be rejected.
      if (previous) {
        const relabeled = layout.cells.map((id) => (id + 1) % SECTION_COUNT);
        assert.notEqual(canonicalLayout(relabeled), previous);
      }
      previous = canon;
      seen.add(canon);
    }
    assert.ok(seen.size > 1);
  });
});

function sortedSectionSizes(cells: readonly number[]): number[] {
  const counts = [0, 0, 0, 0];
  for (let i = 0; i < cells.length; i++) counts[cells[i]]++;
  return counts.sort((a, b) => a - b);
}

describe("Stake Your Claim rounds", { concurrency: false }, () => {
  let game: StakeYourClaim;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    game = new StakeYourClaim();
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it("holds the scored board for 5 seconds", () => {
    assert.equal(REVEAL_MS, 5000);
    const state = pair();
    game.onInit(state);
    openPicking(state);
    lockPicking(state);
    assert.equal(phaseOf(state), "reveal");
    mock.timers.tick(REVEAL_MS - 1);
    assert.equal(phaseOf(state), "reveal");
    assert.equal(read(state).round, 1);
    mock.timers.tick(1);
    assert.equal(phaseOf(state), "intro");
    assert.equal(read(state).round, 2);
  });

  function hidden(payload: any): void {
    assert.equal(payload.sections, undefined);
    assert.equal(payload.picks, undefined);
    assert.equal(payload.roundPoints, undefined);
    assert.equal(payload.cellCount, undefined);
    assert.equal(payload.rank, undefined);
    assert.equal(payload.points, undefined);
    assert.equal(payload.sizes, undefined);
    const encoded = JSON.stringify(payload);
    assert.equal(encoded.includes("cellCount"), false);
    assert.equal(encoded.includes("\"rank\""), false);
    assert.equal(encoded.includes("\"points\""), false);
  }

  it("shows an empty claim board, then a 10 second pick, then ranks worth 5/3/2/1", () => {
    const state = pair();
    game.onInit(state);

    const intro = read(state, "a");
    assert.equal(intro.game, STAKE_YOUR_CLAIM);
    assert.equal(intro.phase, "intro");
    assert.equal(intro.round, 1);
    assert.equal(intro.rounds, ROUND_COUNT);
    assert.equal(intro.cols, GRID_COLS);
    assert.equal(intro.rows, GRID_ROWS);
    assert.equal(intro.cells.length, CELL_COUNT);
    assert.equal(intro.yourPick, null);
    assert.deepEqual(intro.scores, { a: 0, b: 0 });
    hidden(intro);
    hidden(read(state, "b"));
    assert.equal(state.timer, 1);

    state.timer -= 1;
    game.onTick(state);
    assert.equal(phaseOf(state), "intro");
    assert.equal(state.timer, 1);

    mock.timers.tick(INTRO_MS - 1);
    assert.equal(phaseOf(state), "intro");
    mock.timers.tick(1);
    assert.equal(phaseOf(state), "picking");
    assert.equal(state.timer, PICK_SECONDS);

    const picking = read(state, "a");
    hidden(picking);
    const beforeB = player(state, "b").gameData;

    game.onMessage(client("a"), { action: "pick", sectionId: 0 }, state);
    assert.equal(read(state, "a").yourPick, 0);
    assert.equal(player(state, "b").gameData, beforeB);
    hidden(read(state, "b"));
    assert.equal(read(state, "b").yourPick, null);

    // Second tap does not move the claim.
    game.onMessage(client("a"), { action: "pick", sectionId: 1 }, state);
    game.onMessage(client("a"), { action: "pick", sectionId: 2 }, state);
    assert.equal(read(state, "a").yourPick, 0);

    // Not a section, and not a pick from outside the roster.
    game.onMessage(client("a"), { action: "pick", sectionId: 4 }, state);
    game.onMessage(client("a"), { action: "pick", sectionId: 1.5 }, state);
    game.onMessage(client("z"), { action: "pick", sectionId: 1 }, state);
    assert.equal(read(state, "a").yourPick, 0);

    mock.timers.tick(1000);
    assert.equal(state.timer, PICK_SECONDS - 1);
    assert.equal(phaseOf(state), "picking");
    state.timer = 0;
    game.onTick(state);
    assert.equal(state.timer, PICK_SECONDS - 1);

    mock.timers.tick((PICK_SECONDS - 1) * 1000 - 1);
    assert.equal(phaseOf(state), "picking");
    mock.timers.tick(1);

    const reveal = read(state, "a");
    const other = read(state, "b");
    assert.equal(reveal.phase, "reveal");
    assert.equal(other.phase, "reveal");
    assert.deepEqual(reveal.picks, { a: 0, b: null });
    assert.deepEqual(other.picks, reveal.picks);
    assert.equal(reveal.yourPick, 0);
    assert.equal(other.yourPick, null);

    const sections = reveal.sections as Array<{ id: number; cellCount: number; rank: number; points: number }>;
    assert.equal(sections.length, 4);
    assert.deepEqual(sections.map((section) => section.points), [5, 3, 2, 1]);
    assert.deepEqual(sections.map((section) => section.rank), [1, 2, 3, 4]);
    const counted = [0, 0, 0, 0];
    for (const id of reveal.cells as number[]) counted[id]++;
    for (const section of sections) assert.equal(section.cellCount, counted[section.id]);
    const paid = sections.find((section) => section.id === 0);
    assert.ok(paid);
    assert.equal(reveal.roundPoints.a, paid.points);
    assert.equal(reveal.roundPoints.b, 0);
    assert.equal(reveal.scores.a, paid.points);
    assert.equal(reveal.scores.b, 0);
    assert.equal(player(state, "a").gameScore, paid.points);
    assert.equal(player(state, "b").gameScore, 0);

    // The window is already shut. A late claim does not score or replace a lock.
    game.onMessage(client("b"), { action: "pick", sectionId: 1 }, state);
    game.onMessage(client("a"), { action: "pick", sectionId: 3 }, state);
    assert.equal(read(state, "b").roundPoints.b, 0);
    assert.equal(read(state, "b").picks.b, null);
    assert.equal(read(state, "a").picks.a, 0);
    assert.equal(player(state, "b").gameScore, 0);
  });

  it("pays a shared section in full and locks as soon as everyone has picked", () => {
    const state = seat([
      { id: "a", name: "Ada" },
      { id: "b", name: "Bea" },
      { id: "c", name: "Cal" },
    ], "BR");
    game.onInit(state);
    openPicking(state);
    const cells = read(state).cells as number[];
    let largest = 0;
    let smallest = 0;
    for (let id = 1; id < SECTION_COUNT; id++) {
      if (pointsFromCells(cells, id) > pointsFromCells(cells, largest)) largest = id;
      if (pointsFromCells(cells, id) < pointsFromCells(cells, smallest)) smallest = id;
    }
    assert.equal(pointsFromCells(cells, largest), 5);
    assert.equal(pointsFromCells(cells, smallest), 1);
    assert.notEqual(largest, smallest);

    game.onMessage(client("a"), { action: "pick", sectionId: largest }, state);
    game.onMessage(client("b"), { action: "pick", sectionId: largest }, state);
    assert.equal(phaseOf(state), "picking");
    game.onMessage(client("c"), { action: "pick", sectionId: smallest }, state);
    assert.equal(phaseOf(state), "reveal");
    assert.equal(state.timer, 1);

    const reveal = read(state);
    assert.equal(reveal.roundPoints.a, 5);
    assert.equal(reveal.roundPoints.b, 5);
    assert.equal(reveal.roundPoints.c, 1);
    assert.deepEqual(reveal.picks, { a: largest, b: largest, c: smallest });

    finish(game, state, {
      scores: { a: { score: 8, drinks: 0 }, b: { score: 8, drinks: 0 }, c: { score: 5, drinks: 1 } },
      winners: ["a", "b"],
      losers: ["c"],
      tiedIds: ["a", "b"],
      gameScores: { a: 5, b: 5, c: 1 },
    });
  });

  it("scores a disconnect as 0 for that round and restores the live board on rejoin", () => {
    const state = pair();
    game.onInit(state);
    openPicking(state);
    const cells = read(state).cells as number[];
    let largest = 0;
    let other = 1;
    for (let id = 0; id < SECTION_COUNT; id++) {
      if (pointsFromCells(cells, id) === 5) largest = id;
      if (pointsFromCells(cells, id) === 2) other = id;
    }

    game.onMessage(client("a"), { action: "pick", sectionId: largest }, state);
    assert.equal(read(state, "a").yourPick, largest);
    player(state, "a").isConnected = false;
    game.onPlayerDisconnect("a", state);
    assert.equal(phaseOf(state), "picking");
    assert.equal(read(state, "a").yourPick, null);

    // Coming back during the same round does not reopen the claim.
    player(state, "a").isConnected = true;
    game.onPlayerReconnect("a", state);
    assert.equal(read(state, "a").phase, "picking");
    assert.equal(read(state, "a").yourPick, null);
    hidden(read(state, "a"));
    game.onMessage(client("a"), { action: "pick", sectionId: largest }, state);
    assert.equal(read(state, "a").yourPick, null);

    game.onMessage(client("b"), { action: "pick", sectionId: other }, state);
    assert.equal(phaseOf(state), "reveal");
    const reveal = read(state, "a");
    assert.equal(reveal.roundPoints.a, 0);
    assert.equal(reveal.roundPoints.b, 2);
    assert.equal(reveal.picks.a, null);
    assert.equal(reveal.picks.b, other);
    assert.equal(player(state, "a").gameScore, 0);
    assert.equal(player(state, "b").gameScore, 2);
    assert.ok(reveal.sections);
    assert.equal(reveal.yourPick, null);
  });

  it("adds both teammates into the 2v2 total without splitting a shared section", () => {
    const state = seat([
      { id: "a", name: "Ada" },
      { id: "b", name: "Bea" },
      { id: "c", name: "Cal" },
      { id: "d", name: "Dee" },
    ], "2v2");
    game.onInit(state);
    openPicking(state);
    const cells = read(state).cells as number[];
    const sectionFor = (points: number) => {
      for (let id = 0; id < SECTION_COUNT; id++) {
        if (pointsFromCells(cells, id) === points) return id;
      }
      throw new Error(`missing section worth ${points}`);
    };
    const largest = sectionFor(5);
    const second = sectionFor(3);
    const smallest = sectionFor(1);

    game.onMessage(client("a"), { action: "pick", sectionId: largest }, state);
    game.onMessage(client("b"), { action: "pick", sectionId: second }, state);
    game.onMessage(client("c"), { action: "pick", sectionId: smallest }, state);
    game.onMessage(client("d"), { action: "pick", sectionId: smallest }, state);
    assert.equal(phaseOf(state), "reveal");

    const reveal = read(state);
    assert.equal(reveal.roundPoints.a, 5);
    assert.equal(reveal.roundPoints.b, 3);
    assert.equal(reveal.roundPoints.c, 1);
    assert.equal(reveal.roundPoints.d, 1);

    finish(game, state, {
      scores: {
        a: { score: 8, drinks: 0 },
        b: { score: 8, drinks: 0 },
        c: { score: 5, drinks: 1 },
        d: { score: 5, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
      gameScores: { a: 5, b: 3, c: 1, d: 1 },
      result: {
        type: "leaderboard",
        mode: "2v2",
        title: "Stake Your Claim",
        teams: [
          {
            teamIndex: 0,
            teamLabel: "TEAM 1",
            members: [
              { playerId: "a", playerName: "Ada", scoreValue: 5, scoreLabel: "5 pts" },
              { playerId: "b", playerName: "Bea", scoreValue: 3, scoreLabel: "3 pts" },
            ],
            teamScore: 8,
            teamScoreLabel: "8 Team Points",
            isWinner: true,
          },
          {
            teamIndex: 1,
            teamLabel: "TEAM 2",
            members: [
              { playerId: "c", playerName: "Cal", scoreValue: 1, scoreLabel: "1 pts" },
              { playerId: "d", playerName: "Dee", scoreValue: 1, scoreLabel: "1 pts" },
            ],
            teamScore: 2,
            teamScoreLabel: "2 Team Points",
            isWinner: false,
          },
        ],
      },
    });
  });

  it("plays four rounds, crowns the high score, and ties when the totals match", () => {
    const state = pair();
    game.onInit(state);
    const layouts: string[] = [];

    for (let round = 1; round <= ROUND_COUNT; round++) {
      assert.equal(read(state).round, round);
      assert.equal(phaseOf(state), "intro");
      const introCells = read(state).cells as number[];
      const sizes = sortedSectionSizes(introCells);
      const band = ROUND_GAP_BANDS[round - 1];
      assert.equal(sizes.reduce((sum, size) => sum + size, 0), CELL_COUNT, `live round ${round} split`);
      for (let i = 1; i < sizes.length; i++) {
        const gap = sizes[i] - sizes[i - 1];
        assert.ok(gap >= band.minGap && gap <= band.maxGap, `live round ${round} gap ${gap}`);
      }
      layouts.push(canonicalLayout(introCells));
      if (round > 1) assert.notEqual(layouts[round - 1], layouts[round - 2]);
      openPicking(state);
      game.onMessage(client("a"), { action: "pick", sectionId: 0 }, state);
      assert.equal(phaseOf(state), "picking");
      lockPicking(state);
      assert.ok(read(state).roundPoints.a > 0);
      assert.equal(read(state).roundPoints.b, 0);
      mock.timers.tick(REVEAL_MS);
    }

    assert.equal(phaseOf(state), "gameover");
    assert.ok(player(state, "a").gameScore > player(state, "b").gameScore);
    assert.equal(player(state, "b").gameScore, 0);
    const finalScores = read(state).scores;
    assert.equal(finalScores.a, player(state, "a").gameScore);
    assert.equal(finalScores.b, 0);
    assert.ok(read(state).sections);

    state.timer -= 1;
    game.onTick(state);
    assert.equal(state.timer, -1);

    const ada = player(state, "a").gameScore;
    finish(game, state, {
      scores: { a: { score: 5 + 3, drinks: 0 }, b: { score: 5, drinks: 1 } },
      winners: ["a"],
      losers: ["b"],
      tiedIds: [],
      gameScores: { a: ada, b: 0 },
    });
    const board = JSON.parse(state.lastGameResult);
    assert.equal(board.type, "leaderboard");
    assert.equal(board.title, "Stake Your Claim");
    assert.equal(board.leaderboard[0].playerId, "a");
    assert.equal(board.leaderboard[0].scoreValue, ada);
    assert.equal(board.leaderboard[0].isWinner, true);
    assert.equal(board.leaderboard[1].scoreValue, 0);
    assert.equal(board.leaderboard[1].isWinner, false);
  });

  it("uses the shared top-score tie, and a scoreless board is not a win", () => {
    const tied = pair();
    game.onInit(tied);
    for (let round = 1; round <= ROUND_COUNT; round++) {
      openPicking(tied);
      game.onMessage(client("a"), { action: "pick", sectionId: 0 }, tied);
      game.onMessage(client("b"), { action: "pick", sectionId: 0 }, tied);
      assert.equal(phaseOf(tied), "reveal");
      assert.equal(read(tied).roundPoints.a, read(tied).roundPoints.b);
      assert.ok(read(tied).roundPoints.a > 0);
      mock.timers.tick(REVEAL_MS);
    }
    assert.equal(phaseOf(tied), "gameover");
    const shared = player(tied, "a").gameScore;
    assert.equal(player(tied, "b").gameScore, shared);
    finish(game, tied, {
      scores: { a: { score: 8, drinks: 0 }, b: { score: 8, drinks: 0 } },
      winners: ["a", "b"],
      losers: [],
      tiedIds: ["a", "b"],
      gameScores: { a: shared, b: shared },
    });

    const quiet = new StakeYourClaim();
    const blank = pair();
    quiet.onInit(blank);
    for (let round = 1; round <= ROUND_COUNT; round++) {
      openPicking(blank);
      lockPicking(blank);
      assert.equal(read(blank).roundPoints.a, 0);
      assert.equal(read(blank).roundPoints.b, 0);
      mock.timers.tick(REVEAL_MS);
    }
    finish(quiet, blank, {
      scores: { a: { score: 5, drinks: 1 }, b: { score: 5, drinks: 1 } },
      winners: [],
      losers: ["a", "b"],
      tiedIds: [],
      gameScores: { a: 0, b: 0 },
    });
  });

  it("keeps four sections for a full Battle Royale and pays each claim in full", () => {
    const ids = Array.from({ length: 12 }, (_, index) => ({ id: `p${index}`, name: `P${index}` }));
    const state = seat(ids, "BR");
    game.onInit(state);
    openPicking(state);
    const cells = read(state).cells as number[];
    const present = new Set(cells);
    assert.equal(present.size, 4);
    for (let index = 0; index < ids.length; index++) {
      game.onMessage(client(ids[index].id), { action: "pick", sectionId: index % SECTION_COUNT }, state);
    }
    assert.equal(phaseOf(state), "reveal");
    const reveal = read(state);
    assert.equal(reveal.sections.length, 4);
    for (let index = 0; index < ids.length; index++) {
      const sectionId = index % SECTION_COUNT;
      assert.equal(reveal.roundPoints[ids[index].id], pointsFromCells(cells, sectionId));
    }
    const result = game.onEnd(state);
    const top = Math.max(...ids.map((entry) => reveal.roundPoints[entry.id] as number));
    const expectedWinners = ids.map((entry) => entry.id).filter((id) => reveal.roundPoints[id] === top);
    assert.deepEqual(result.winners, expectedWinners);
    assert.deepEqual(result.tiedIds, expectedWinners);
    assert.equal(expectedWinners.length, 3);
    assert.equal(JSON.parse(state.lastGameResult).leaderboard.length, 12);
  });
});

describe("Stake Your Claim wheel", () => {
  it("is in the wheel pool for 2v2 and starts a round from the playing phase", () => {
    const room = new LobbyRoom();
    room.onCreate({});
    room.broadcast = (() => {}) as LobbyRoom["broadcast"];
    for (const id of ["a", "b", "c", "d"]) {
      const entry = new Player();
      entry.id = id;
      entry.name = id;
      entry.isConnected = true;
      entry.score = 5;
      room.state.players.set(id, entry);
    }
    room.state.phase = "chart";

    const random = Math.random;
    const rolls = [0.1, 0.999];
    let roll = 0;
    Math.random = () => rolls[Math.min(roll++, rolls.length - 1)];
    try {
      assert.equal(room.startWheelPhase(), true);
    } finally {
      Math.random = random;
    }
    assert.equal(room.state.currentCategory, STAKE_YOUR_CLAIM);
    assert.equal(room.state.currentGameType, "2v2");
    assert.equal(room.state.selectedPlayers.length, 4);

    room.startPlayingPhase();
    try {
      assert.equal(room.state.phase, "playing");
      const first = room.state.selectedPlayers[0];
      assert.equal(JSON.parse(room.state.players.get(first)?.gameData || "{}").phase, "intro");
      assert.equal(room.state.timer, 1);
    } finally {
      clearInterval(room.gameLoopInterval);
      room.activeGame?.onEnd(room.state);
    }
  });
});
