import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyFairTurnRound,
  fairTurnPlayersFromRecords,
  pickFairContestants,
  type FairTurnRecord,
} from "../src/online/fairTurns";

function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function playerIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `p${index + 1}`);
}

function simulateRounds(
  count: number,
  pickCount: number,
  rounds: number,
  seed: number,
): { picks: string[][]; sitOuts: string[][] } {
  const ids = playerIds(count);
  const records = new Map<string, FairTurnRecord>();
  const rng = seededRng(seed);
  const picks: string[][] = [];
  const sitOuts: string[][] = [];

  for (let round = 1; round <= rounds; round++) {
    const picked = pickFairContestants(fairTurnPlayersFromRecords(ids, records), pickCount, rng);
    picks.push(picked);
    const selected = new Set(picked);
    sitOuts.push(ids.filter((id) => !selected.has(id)));
    applyFairTurnRound(records, ids, selected, round);
  }

  return { picks, sitOuts };
}

function consecutiveSitOuts(sitOuts: string[][], playerId: string): number {
  let longest = 0;
  let current = 0;
  for (const round of sitOuts) {
    if (round.includes(playerId)) {
      current += 1;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  return longest;
}

describe("fair contestant selection", () => {
  it("returns every player when the mode needs the whole room", () => {
    const players = fairTurnPlayersFromRecords(["a", "b", "c"], new Map());
    assert.deepEqual(pickFairContestants(players, 3, seededRng(1)).slice().sort(), ["a", "b", "c"]);
  });

  it("chooses players who sat out the previous round before players who just played", () => {
    const records = new Map<string, FairTurnRecord>();
    applyFairTurnRound(records, ["a", "b", "c", "d"], new Set(["a", "b"]), 1);
    const picked = pickFairContestants(
      fairTurnPlayersFromRecords(["a", "b", "c", "d"], records),
      2,
      seededRng(7),
    );
    assert.deepEqual(picked.slice().sort(), ["c", "d"]);
  });

  it("keeps 3, 7, and 12 player two-seat rotations fair across 10 rounds", () => {
    for (const count of [3, 7, 12]) {
      const { picks, sitOuts } = simulateRounds(count, 2, 10, 20 + count);
      assert.equal(picks.length, 10);
      for (let round = 1; round < picks.length; round++) {
        const previousSitOuts = new Set(sitOuts[round - 1]);
        const previousPlayers = new Set(picks[round - 1]);
        for (const id of picks[round]) {
          if (previousPlayers.has(id)) {
            const satOutAvailable = [...previousSitOuts].some((sitOutId) => !picks[round].includes(sitOutId));
            assert.equal(
              satOutAvailable,
              false,
              `${count} players round ${round + 1} picked ${id} who just played while a sit-out was still available`,
            );
          }
        }
      }
      const maxSitOut = Math.max(...playerIds(count).map((id) => consecutiveSitOuts(sitOuts, id)));
      const expectedMax = Math.ceil(count / 2) - 1;
      assert.ok(
        maxSitOut <= expectedMax,
        `${count} players sat out ${maxSitOut} rounds in a row; expected at most ${expectedMax}`,
      );
    }
  });

  it("prioritizes sit-outs for 2v2 across 10 rounds with 7 and 12 players", () => {
    for (const count of [7, 12]) {
      const { picks, sitOuts } = simulateRounds(count, 4, 10, 40 + count);
      for (let round = 1; round < picks.length; round++) {
        const previousSitOuts = new Set(sitOuts[round - 1]);
        const previousPlayers = new Set(picks[round - 1]);
        const unusedSitOuts = [...previousSitOuts].filter((id) => !picks[round].includes(id));
        for (const id of picks[round]) {
          if (previousPlayers.has(id)) {
            assert.equal(
              unusedSitOuts.length,
              0,
              `${count} players round ${round + 1} picked ${id} who just played while ${unusedSitOuts.join(",")} still sat out`,
            );
          }
        }
      }
    }
  });
});
