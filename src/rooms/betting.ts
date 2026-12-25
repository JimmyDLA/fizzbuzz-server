import { GameResult } from "../games/IMiniGame";

/**
 * Every 5th round is a betting round. Points are the coins.
 * The wheel still picks the mini-game, and the mode is Battle Royale.
 * The pot payout replaces the normal +3 and uses the Top-Heavy Poker Split.
 * Drinks still come from the game result.
 */

export const BETTING_STAKE = 3;

export const BETTING_ROUND_EVENT = "BettingRoundEvent";
export const BETTING_PAYOUT_EVENT = "BettingPayoutEvent";

export function isBettingRound(roundCount: number): boolean {
  return Number.isInteger(roundCount) && roundCount > 0 && roundCount % 5 === 0;
}

/**
 * min(3, points the player currently has), never below 0.
 * A fractional point total wagers the whole points below it.
 */
export function wagerForPoints(points: number): number {
  if (!Number.isFinite(points) || points <= 0) return 0;
  return Math.min(BETTING_STAKE, Math.floor(points));
}

export interface BettingWagerView {
  playerId: string;
  name: string;
  wager: number;
}

export interface BettingRoundPayload {
  roundCount: number;
  pot: number;
  /** Betting rounds are always Battle Royale. */
  mode: "BR";
  wagers: BettingWagerView[];
}

export interface BettingPayoutView {
  playerId: string;
  name: string;
  wager: number;
  payout: number;
  /** payout − wager. This is the scoreboard delta for the round. */
  net: number;
  /**
   * 1-based competition rank. Tied players share the best rank in the tie
   * (two players tied for 1st are both rank 1, and the next player is rank 3).
   * 0 only when the round has no placement, such as an abort.
   */
  rank: number;
}

/** Why the pot moved back out to players. */
export type BettingPayoutReason = "payout" | "no-action" | "aborted" | "unresolved";

export interface BettingPayoutPayload {
  roundCount: number;
  pot: number;
  refunded: boolean;
  reason: BettingPayoutReason;
  payouts: BettingPayoutView[];
}

export interface Placement {
  playerId: string;
  /** Higher is better. Equal values tie and share the average of those ranks' weights. */
  standing: number;
}

export interface PayoutShare {
  playerId: string;
  rank: number;
  payout: number;
}

/**
 * No winner means there is no placement to pay, so the pot is refunded.
 * `applyNoActionRound` has already turned an all-zero `actionScores` report
 * into this shape (Lumber Cut with no finished cut, Turbo on a blank board).
 * A game that already reports no winners (a zero board, a Simon Says round-0
 * timeout) refunds the same way. Drinks still apply.
 */
export function isNoActionResult(result: GameResult): boolean {
  return result.winners.length === 0;
}

/**
 * Double Points on a real betting payout doubles a positive pot share.
 * Call this only when `reason === "payout"`. Refunds (`no-action`, `aborted`,
 * `unresolved`) return the stake unchanged. A 0 share stays 0, and a missing
 * or corrupt `activeEffects` string leaves the base share as-is.
 */
export function bettingPayoutWithDoublePoints(basePayout: number, activeEffects: string): number {
  if (!(basePayout > 0) || !activeEffects) return basePayout;
  try {
    const fx = JSON.parse(activeEffects) as { doublePoints?: unknown };
    if (fx && fx.doublePoints) return basePayout * 2;
  } catch {
    // Corrupt effects leave the base share unchanged.
  }
  return basePayout;
}

interface LeaderboardRow {
  playerId?: unknown;
  scoreValue?: unknown;
}

/**
 * Standings for the players who wagered.
 * A leaderboard with numeric `scoreValue` is the placement (higher is better).
 * Cyclone already stores the negated distance there, so closer is higher.
 * Elimination games such as Hot Potato omit `scoreValue`. Winners then share
 * the top standing and losers share the bottom. Anyone the game did not list
 * finishes last, tied with other unlisted players.
 */
export function standingsForPlayers(
  playerIds: readonly string[],
  result: GameResult,
  lastGameResult: string,
): Placement[] {
  const rows = placementRows(lastGameResult);
  const scoreById = new Map<string, number>();
  let usedScores = false;
  if (rows) {
    for (const row of rows) {
      if (typeof row.playerId !== "string") continue;
      if (typeof row.scoreValue === "number" && Number.isFinite(row.scoreValue)) {
        scoreById.set(row.playerId, row.scoreValue);
        usedScores = true;
      }
    }
  }

  if (!usedScores) {
    const winners = new Set(result.winners);
    const losers = new Set(result.losers);
    for (const id of playerIds) {
      if (winners.has(id)) scoreById.set(id, 1);
      else if (losers.has(id)) scoreById.set(id, 0);
      else scoreById.set(id, -1);
    }
  }

  return playerIds.map((playerId) => ({
    playerId,
    standing: scoreById.has(playerId) ? scoreById.get(playerId)! : Number.NEGATIVE_INFINITY,
  }));
}

function placementRows(lastGameResult: string): LeaderboardRow[] | null {
  if (!lastGameResult) return null;
  try {
    const parsed = JSON.parse(lastGameResult) as {
      leaderboard?: unknown;
      timeline?: unknown;
    };
    if (!parsed) return null;
    // Tapping, Cyclone, Lumber, Balloon, Simon, Scrabble, Screen Painting,
    // Perfection, and Stake Your Claim report scoreValue on leaderboard.
    // Math and Trivia report it on timeline. Hot Potato has no scoreValue.
    for (const key of ["leaderboard", "timeline"] as const) {
      const rows = parsed[key];
      if (!Array.isArray(rows)) continue;
      const scored = (rows as LeaderboardRow[]).filter((row) => (
        typeof row?.playerId === "string"
        && typeof row.scoreValue === "number"
        && Number.isFinite(row.scoreValue)
      ));
      if (scored.length > 0) return scored;
    }
    return null;
  } catch {
    return null;
  }
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
}

function lcm(a: number, b: number): number {
  return (a / gcd(a, b)) * b;
}

/**
 * Top-Heavy Poker Split percentages for `n` ranked seats, 1st through last.
 * Paid places depend on table size; every later rank is 0:
 * 1 → 100; 2 → 100/0; 3 → 75/25/0; 4 → 70/30/0/0; 5+ → 60/27/13 and 0 after 3rd.
 */
export function placeWeights(n: number): number[] {
  if (!Number.isInteger(n) || n <= 0) return [];
  if (n === 1) return [100];
  if (n === 2) return [100, 0];
  if (n === 3) return [75, 25, 0];
  if (n === 4) return [70, 30, 0, 0];
  const weights = Array.from({ length: n }, () => 0);
  weights[0] = 60;
  weights[1] = 27;
  weights[2] = 13;
  return weights;
}

/**
 * Pot split. Place weight is the Top-Heavy Poker Split for this table size.
 * Tied players each take the average of the weights of the places they occupy,
 * as an exact fraction. Omit `stakes` to give every player a stake of 1, which
 * is the plain-rank split a betting round uses: every seat is paid by rank,
 * including a wager of 0. The pot itself is still the sum of the locked
 * stakes, min(3, score) each.
 * Exact share is pot × (stake × weight) / Σ(stake × weight). A stake of 0 or
 * a 0% place has scaled weight 0 and is paid 0. Each share is floored.
 * Leftover points go out by simple largest remainder among positive-weight
 * members only: the biggest remainder first, a better place wins a remainder
 * tie, and earliest input order breaks a tie on the same place. A 0% rank
 * never receives a leftover coin. Tied players then differ by at most one
 * coin. A worse place who staked more may still receive more than a better
 * place. The shares of a positive-weight split add up to `pot`.
 */
export function splitPot(
  placements: readonly Placement[],
  pot: number,
  stakes?: Readonly<Record<string, number>>,
): PayoutShare[] {
  const n = placements.length;
  if (n === 0) return [];

  const safePot = Number.isFinite(pot) ? Math.max(0, Math.floor(pot)) : 0;
  const ordered = placements.map((placement, order) => ({
    ...placement,
    order,
    stake: stakes
      ? Math.max(0, Math.floor(stakes[placement.playerId] ?? 0))
      : 1,
  }));
  ordered.sort((a, b) => {
    if (a.standing !== b.standing) return b.standing - a.standing;
    return a.order - b.order;
  });

  interface Member {
    playerId: string;
    rank: number;
    stake: number;
    /** Average Top-Heavy place-weight, in lowest terms. */
    weightNum: number;
    weightDen: number;
    order: number;
    floor: number;
    remainder: number;
  }

  const weights = placeWeights(n);
  const groups: Member[][] = [];
  let index = 0;
  while (index < ordered.length) {
    const standing = ordered[index].standing;
    let end = index + 1;
    while (end < ordered.length && ordered[end].standing === standing) end += 1;
    const rank = index + 1;
    const groupSize = end - index;
    let weightSum = 0;
    for (let offset = 0; offset < groupSize; offset += 1) {
      weightSum += weights[rank + offset - 1] ?? 0;
    }
    const divisor = gcd(weightSum, groupSize);
    const weightNum = weightSum / divisor;
    const weightDen = groupSize / divisor;
    const group: Member[] = [];
    for (let cursor = index; cursor < end; cursor += 1) {
      group.push({
        playerId: ordered[cursor].playerId,
        rank,
        stake: ordered[cursor].stake,
        weightNum,
        weightDen,
        order: ordered[cursor].order,
        floor: 0,
        remainder: 0,
      });
    }
    groups.push(group);
    index = end;
  }

  const members = groups.flat();
  const scale = members.reduce((acc, member) => lcm(acc, member.weightDen), 1);
  const scaledWeight = members.map((member) => (
    member.stake * member.weightNum * (scale / member.weightDen)
  ));
  const weightTotal = scaledWeight.reduce((sum, value) => sum + value, 0);
  if (weightTotal === 0 || safePot === 0) {
    return members.map((member) => ({
      playerId: member.playerId,
      rank: member.rank,
      payout: 0,
    }));
  }

  for (let memberIndex = 0; memberIndex < members.length; memberIndex += 1) {
    const numerator = safePot * scaledWeight[memberIndex];
    members[memberIndex].floor = Math.floor(numerator / weightTotal);
    members[memberIndex].remainder = numerator % weightTotal;
  }
  let leftover = safePot - members.reduce((sum, member) => sum + member.floor, 0);
  const extra = new Map<string, number>();
  const byRemainder = members
    .map((member, memberIndex) => ({ member, scaled: scaledWeight[memberIndex] }))
    .filter((entry) => entry.scaled > 0)
    .map((entry) => entry.member)
    .sort((a, b) => {
      if (a.remainder !== b.remainder) return b.remainder - a.remainder;
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.order - b.order;
    });
  for (const member of byRemainder) {
    if (leftover <= 0) break;
    extra.set(member.playerId, (extra.get(member.playerId) ?? 0) + 1);
    leftover -= 1;
  }

  return members.map((member) => ({
    playerId: member.playerId,
    rank: member.rank,
    payout: member.floor + (extra.get(member.playerId) ?? 0),
  }));
}
