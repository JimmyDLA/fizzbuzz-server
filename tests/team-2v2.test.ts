import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BalloonInflate } from "../src/games/BalloonInflate";
import { Cyclone } from "../src/games/Cyclone";
import { GameResult, IMiniGame } from "../src/games/IMiniGame";
import { LumberCut } from "../src/games/LumberCut";
import { MathProblem } from "../src/games/MathProblem";
import { Scrabble } from "../src/games/Scrabble";
import { ScreenPainting } from "../src/games/ScreenPainting";
import { SimonSays } from "../src/games/SimonSays";
import { StakeYourClaim } from "../src/games/StakeYourClaim";
import { TappingRace } from "../src/games/TappingRace";
import {
  apply2v2WinnerSafetyNet,
  build2v2Result,
  decideHigherTeamScore,
  is2v2Round,
} from "../src/games/team2v2";
import { Trivia } from "../src/games/Trivia";
import { Perfection } from "../src/games/Perfection";
import { LobbyRoom, NON_2V2_CATEGORIES } from "../src/rooms/LobbyRoom";
import { LobbyState } from "../src/rooms/schema/LobbyState";
import {
  client,
  finish,
  makeState,
  player,
  repeat,
  settle,
  withClock,
} from "./helpers";

const FOUR = [
  { id: "a", name: "Ada" },
  { id: "b", name: "Bea" },
  { id: "c", name: "Cal" },
  { id: "d", name: "Dee" },
];

function four(type: "2v2" | "BR", scores: Record<string, number> = {}): LobbyState {
  return makeState({
    type,
    players: FOUR.map((entry) => ({ ...entry, gameScore: scores[entry.id] ?? 0 })),
  });
}

function parsed(state: LobbyState): any {
  return JSON.parse(state.lastGameResult);
}

function memberById(result: any, playerId: string): { playerId: string; playerName: string; scoreValue: number; scoreLabel: string } {
  for (const team of result.teams) {
    const member = team.members.find((entry: { playerId: string }) => entry.playerId === playerId);
    if (member) return member;
  }
  throw new Error(`missing member ${playerId}`);
}

function assertTeamPayload(
  state: LobbyState,
  title: string,
  type: "leaderboard" | "timeline",
  expectedMembers: Record<string, { scoreValue: number; scoreLabel: string }>,
): void {
  const result = parsed(state);
  const raw = state.lastGameResult;
  assert.equal(result.type, type, title);
  assert.equal(result.mode, "2v2", title);
  assert.equal(result.title, title);
  assert.equal(Array.isArray(result.teams), true, title);
  assert.equal(result.teams.length, 2, title);
  assert.equal(result.leaderboard, undefined, title);
  assert.equal(result.timeline, undefined, title);
  assert.equal(raw.includes("Individually"), false, title);
  assert.equal(raw.includes("(Team:"), false, title);
  assert.equal(raw.includes("ind."), false, title);
  for (const team of result.teams) {
    assert.equal(team.members.length, 2);
    assert.equal(typeof team.teamScore, "number");
    assert.equal(typeof team.teamScoreLabel, "string");
    assert.equal(typeof team.isWinner, "boolean");
    assert.equal("scoreValue" in team, false);
    assert.equal("events" in team, false);
    for (const member of team.members) {
      assert.equal(typeof member.playerId, "string");
      assert.equal(typeof member.playerName, "string");
      assert.equal(typeof member.scoreValue, "number", `${title} ${member.playerId} scoreValue`);
      assert.equal(typeof member.scoreLabel, "string", `${title} ${member.playerId} scoreLabel`);
      assert.equal("events" in member, false, `${title} ${member.playerId} events`);
      const expected = expectedMembers[member.playerId];
      assert.ok(expected, `${title} unexpected member ${member.playerId}`);
      assert.equal(member.scoreValue, expected.scoreValue, `${title} ${member.playerId} scoreValue`);
      assert.equal(member.scoreLabel, expected.scoreLabel, `${title} ${member.playerId} scoreLabel`);
    }
  }
  if (result.teams[0].isWinner !== result.teams[1].isWinner) {
    assert.equal(result.teams[0].isWinner, true, `${title} winning team first`);
  }
}

function pumps(game: BalloonInflate, state: LobbyState, id: string, times: number): void {
  withClock((advance) => {
    repeat(times, () => {
      game.onMessage(client(id), { action: "pump" }, state);
      advance(80);
    });
  });
}

describe("2v2 helper", () => {
  it("pairs selectedPlayers 0+1 as TEAM 1 and 2+3 as TEAM 2", () => {
    const state = four("2v2", { a: 4, b: 1, c: 2, d: 2 });
    assert.equal(is2v2Round(state), true);
    const decided = decideHigherTeamScore(["a", "b", "c", "d"], 5, 4);
    assert.deepEqual(decided.winners, ["a", "b"]);
    const payload = build2v2Result({
      type: "leaderboard",
      title: "Example",
      state,
      ids: ["a", "b", "c", "d"],
      team1Score: 5,
      team2Score: 4,
      team1ScoreLabel: "5",
      team2ScoreLabel: "4",
      winners: decided.winners,
      memberScores: {
        a: { scoreValue: 4, scoreLabel: "4" },
        b: { scoreValue: 1, scoreLabel: "1" },
        c: { scoreValue: 2, scoreLabel: "2" },
        d: { scoreValue: 2, scoreLabel: "2" },
      },
    });
    assert.equal(payload.teams[0].teamLabel, "TEAM 1");
    assert.deepEqual(payload.teams[0].members.map((member) => member.playerId), ["a", "b"]);
    assert.equal(payload.teams[0].members[0].scoreValue, 4);
    assert.equal(payload.teams[0].members[0].scoreLabel, "4");
    assert.equal(payload.teams[0].members[1].scoreValue, 1);
    assert.equal(payload.teams[0].members[1].scoreLabel, "1");
    assert.equal(payload.teams[1].teamLabel, "TEAM 2");
    assert.deepEqual(payload.teams[1].members.map((member) => member.playerId), ["c", "d"]);
    assert.equal(payload.teams[1].members[0].scoreValue, 2);
    assert.equal(payload.teams[1].members[1].scoreLabel, "2");
  });

  it("safety net adds the missing teammate so both get +3", () => {
    const state = four("2v2");
    state.lastGameResult = JSON.stringify({
      type: "leaderboard",
      mode: "2v2",
      title: "Example",
      teams: [
        {
          teamIndex: 0,
          teamLabel: "TEAM 1",
          members: [{ playerId: "a", playerName: "Ada" }, { playerId: "b", playerName: "Bea" }],
          teamScore: 1,
          teamScoreLabel: "1",
          isWinner: true,
        },
        {
          teamIndex: 1,
          teamLabel: "TEAM 2",
          members: [{ playerId: "c", playerName: "Cal" }, { playerId: "d", playerName: "Dee" }],
          teamScore: 0,
          teamScoreLabel: "0",
          isWinner: false,
        },
      ],
    });
    const patched = apply2v2WinnerSafetyNet(state, {
      winners: ["a"],
      losers: ["b", "c", "d"],
      tiedIds: [],
    });
    assert.deepEqual(patched.winners, ["a", "b"]);
    assert.deepEqual(patched.losers, ["c", "d"]);
    assert.deepEqual(state.lastWinners.toArray(), ["a", "b"]);
    assert.deepEqual(state.lastLosers.toArray(), ["c", "d"]);
    const result = parsed(state);
    assert.equal(result.teams[0].isWinner, true);
    assert.equal(result.teams[1].isWinner, false);
  });
});

describe("LobbyRoom 2v2 safety net", () => {
  it("awards +3 to both teammates when a game reports only one winner", () => {
    const state = four("2v2");
    const room = new LobbyRoom();
    room.setState(state);
    const partial: IMiniGame = {
      onInit() {},
      onMessage() {},
      onTick() {},
      onEnd(current): GameResult {
        current.lastWinners.clear();
        current.lastLosers.clear();
        current.lastWinners.push("a");
        current.lastLosers.push("b", "c", "d");
        current.lastGameResult = JSON.stringify({
          type: "leaderboard",
          mode: "2v2",
          title: "Partial",
          teams: [
            {
              teamIndex: 1,
              teamLabel: "TEAM 2",
              members: [{ playerId: "c", playerName: "Cal" }, { playerId: "d", playerName: "Dee" }],
              teamScore: 0,
              teamScoreLabel: "0",
              isWinner: false,
            },
            {
              teamIndex: 0,
              teamLabel: "TEAM 1",
              members: [{ playerId: "a", playerName: "Ada" }, { playerId: "b", playerName: "Bea" }],
              teamScore: 1,
              teamScoreLabel: "1",
              isWinner: false,
            },
          ],
        });
        return { winners: ["a"], losers: ["b", "c", "d"], tiedIds: [] };
      },
    };
    room.activeGame = partial;
    room.applyActiveGameResult();
    assert.equal(player(state, "a").score, 3);
    assert.equal(player(state, "b").score, 3);
    assert.equal(player(state, "c").score, 0);
    assert.equal(player(state, "d").score, 0);
    assert.equal(player(state, "c").drinks, 1);
    assert.equal(player(state, "d").drinks, 1);
    assert.deepEqual(state.lastWinners.toArray(), ["a", "b"]);
    assert.deepEqual(state.lastLosers.toArray(), ["c", "d"]);
    const result = parsed(state);
    const team1 = result.teams.find((team: { teamIndex: number }) => team.teamIndex === 0);
    const team2 = result.teams.find((team: { teamIndex: number }) => team.teamIndex === 1);
    assert.equal(team1.isWinner, true);
    assert.equal(team2.isWinner, false);
  });
});

describe("2v2 team payloads", () => {
  it("emits team results with member scores for all 11 2v2 games and keeps BR payloads individual", () => {
    const cases: Array<{
      title: string;
      type: "leaderboard" | "timeline";
      members: Record<string, { scoreValue: number; scoreLabel: string }>;
      run: (state: LobbyState) => void;
    }> = [
      {
        title: "Final Tap Counts",
        type: "leaderboard",
        members: {
          a: { scoreValue: 5, scoreLabel: "5 Taps" },
          b: { scoreValue: 1, scoreLabel: "1 Taps" },
          c: { scoreValue: 2, scoreLabel: "2 Taps" },
          d: { scoreValue: 2, scoreLabel: "2 Taps" },
        },
        run: (state) => {
          player(state, "a").gameScore = 5;
          player(state, "b").gameScore = 1;
          player(state, "c").gameScore = 2;
          player(state, "d").gameScore = 2;
          settle(new TappingRace(), state);
        },
      },
      {
        title: "Math Breakdown",
        type: "timeline",
        members: {
          a: { scoreValue: 3, scoreLabel: "3/5" },
          b: { scoreValue: 0, scoreLabel: "0/5" },
          c: { scoreValue: 1, scoreLabel: "1/5" },
          d: { scoreValue: 0, scoreLabel: "0/5" },
        },
        run: (state) => {
          player(state, "a").gameScore = 3;
          player(state, "c").gameScore = 1;
          settle(new MathProblem(), state);
        },
      },
      {
        title: "Trivia Breakdown",
        type: "timeline",
        members: {
          a: { scoreValue: 2, scoreLabel: "2/5" },
          b: { scoreValue: 2, scoreLabel: "2/5" },
          c: { scoreValue: 1, scoreLabel: "1/5" },
          d: { scoreValue: 0, scoreLabel: "0/5" },
        },
        run: (state) => {
          player(state, "a").gameScore = 2;
          player(state, "b").gameScore = 2;
          player(state, "c").gameScore = 1;
          settle(new Trivia(), state);
        },
      },
      {
        title: "Scrabble Results",
        type: "leaderboard",
        members: {
          a: { scoreValue: 2, scoreLabel: "2 pts" },
          b: { scoreValue: 1, scoreLabel: "1 pts" },
          c: { scoreValue: 8, scoreLabel: "8 pts" },
          d: { scoreValue: 0, scoreLabel: "0 pts" },
        },
        run: (state) => {
          player(state, "a").gameScore = 2;
          player(state, "b").gameScore = 1;
          player(state, "c").gameScore = 8;
          player(state, "d").gameScore = 0;
          settle(new Scrabble(), state);
        },
      },
      {
        title: "Cyclone Precision",
        type: "leaderboard",
        members: {
          a: { scoreValue: 0, scoreLabel: "BULLSEYE!" },
          b: { scoreValue: -1, scoreLabel: "Missed by 1" },
          c: { scoreValue: -8, scoreLabel: "Missed by 8" },
          d: { scoreValue: -8, scoreLabel: "Missed by 8" },
        },
        run: (state) => {
          const game = new Cyclone();
          game.onInit(state);
          game.onMessage(client("a"), { action: "stop", index: 0 }, state);
          game.onMessage(client("b"), { action: "stop", index: 1 }, state);
          game.onMessage(client("c"), { action: "stop", index: 8 }, state);
          game.onMessage(client("d"), { action: "stop", index: 8 }, state);
          settle(game, state);
        },
      },
      {
        title: "Lumber Cut Results",
        type: "leaderboard",
        members: {
          a: { scoreValue: 4, scoreLabel: "4 Logs" },
          b: { scoreValue: 4, scoreLabel: "4 Logs" },
          c: { scoreValue: 1, scoreLabel: "1 Logs" },
          d: { scoreValue: 1, scoreLabel: "1 Logs" },
        },
        run: (state) => {
          const game = new LumberCut();
          game.onInit(state);
          const data = JSON.parse(player(state, "a").gameData);
          data.teams[0].pairs = 4;
          data.teams[1].pairs = 1;
          player(state, "a").gameData = JSON.stringify(data);
          settle(game, state);
        },
      },
      {
        title: "Simon Says Results",
        type: "leaderboard",
        members: {
          a: { scoreValue: 3, scoreLabel: "3 Rounds" },
          b: { scoreValue: 1, scoreLabel: "1 Rounds" },
          c: { scoreValue: 2, scoreLabel: "2 Rounds" },
          d: { scoreValue: 1, scoreLabel: "1 Rounds" },
        },
        run: (state) => {
          player(state, "a").gameScore = 3;
          player(state, "b").gameScore = 1;
          player(state, "c").gameScore = 2;
          player(state, "d").gameScore = 1;
          player(state, "a").gameData = JSON.stringify({ winners: ["c"], activePlayers: [] });
          settle(new SimonSays(), state);
        },
      },
      {
        title: "Painting Race Results",
        type: "leaderboard",
        members: {
          a: { scoreValue: 40, scoreLabel: "40%" },
          b: { scoreValue: 40, scoreLabel: "40%" },
          c: { scoreValue: 10, scoreLabel: "10%" },
          d: { scoreValue: 10, scoreLabel: "10%" },
        },
        run: (state) => {
          player(state, "a").gameScore = 40;
          player(state, "b").gameScore = 40;
          player(state, "c").gameScore = 10;
          player(state, "d").gameScore = 10;
          settle(new ScreenPainting(), state);
        },
      },
      {
        title: "Balloon Sizes",
        type: "leaderboard",
        members: {
          a: { scoreValue: 12, scoreLabel: "12%" },
          b: { scoreValue: 0, scoreLabel: "0%" },
          c: { scoreValue: 4, scoreLabel: "4%" },
          d: { scoreValue: 0, scoreLabel: "0%" },
        },
        run: (state) => {
          const game = new BalloonInflate();
          game.onInit(state);
          pumps(game, state, "a", 3);
          pumps(game, state, "c", 1);
          settle(game, state);
        },
      },
      {
        title: "Perfection Placement Results",
        type: "leaderboard",
        members: {
          a: { scoreValue: 8, scoreLabel: "8 Matched" },
          b: { scoreValue: 4, scoreLabel: "4 Matched" },
          c: { scoreValue: 3, scoreLabel: "3 Matched" },
          d: { scoreValue: 2, scoreLabel: "2 Matched" },
        },
        run: (state) => {
          player(state, "a").gameScore = 8;
          player(state, "b").gameScore = 4;
          player(state, "c").gameScore = 3;
          player(state, "d").gameScore = 2;
          settle(new Perfection(), state);
        },
      },
    ];

    for (const entry of cases) {
      const state = four("2v2");
      entry.run(state);
      assertTeamPayload(state, entry.title, entry.type, entry.members);
    }

    const stake = four("2v2");
    const stakeGame = new StakeYourClaim();
    stakeGame.onInit(stake);
    settle(stakeGame, stake);
    assertTeamPayload(stake, "Stake Your Claim", "leaderboard", {
      a: { scoreValue: 0, scoreLabel: "0 pts" },
      b: { scoreValue: 0, scoreLabel: "0 pts" },
      c: { scoreValue: 0, scoreLabel: "0 pts" },
      d: { scoreValue: 0, scoreLabel: "0 pts" },
    });

    const br = makeState({
      type: "BR",
      players: [
        { id: "a", name: "Ada", gameScore: 4 },
        { id: "b", name: "Bea", gameScore: 1 },
      ],
    });
    settle(new TappingRace(), br);
    const brResult = parsed(br);
    assert.equal(brResult.mode, undefined);
    assert.equal(brResult.teams, undefined);
    assert.equal(brResult.leaderboard[0].playerId, "a");
    assert.equal(brResult.leaderboard[0].scoreValue, 4);

    const triviaBr = makeState({
      type: "BR",
      players: [
        { id: "a", name: "Ada", gameScore: 2 },
        { id: "b", name: "Bea", gameScore: 1 },
      ],
    });
    settle(new Trivia(), triviaBr);
    const triviaResult = parsed(triviaBr);
    assert.equal(triviaResult.type, "timeline");
    assert.equal(triviaResult.mode, undefined);
    assert.ok(Array.isArray(triviaResult.timeline[0].events));
  });

  it("sorts the winning Scrabble team first even when a loser has the top individual score", () => {
    const state = four("2v2");
    player(state, "a").gameScore = 2;
    player(state, "b").gameScore = 6;
    player(state, "c").gameScore = 7;
    player(state, "d").gameScore = 0;
    finish(new Scrabble(), state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.teams[0].teamIndex, 0);
    assert.equal(result.teams[0].teamScore, 8);
    assert.equal(result.teams[0].isWinner, true);
    assert.equal(result.teams[1].teamScore, 7);
    assert.equal(result.teams[1].isWinner, false);
  });
});

describe("Balloon Inflate 2v2 both-finish", () => {
  it("locks one popped player at 100% without ending the round", () => {
    const state = four("2v2");
    const game = new BalloonInflate();
    game.onInit(state);
    state.timer = 18;
    pumps(game, state, "a", 25);
    assert.equal(state.timer, 18);
    const data = JSON.parse(player(state, "a").gameData);
    assert.equal(data.size, 100);
    assert.equal(data.burst, true);
    assert.deepEqual(data.poppedPlayerIds, ["a"]);
    game.onTick(state);
    assert.equal(JSON.parse(player(state, "a").gameData).size, 100);
    pumps(game, state, "a", 3);
    assert.equal(JSON.parse(player(state, "a").gameData).size, 100);
  });

  it("ends early only when both teammates pop, even if the other team has a higher leftover total", () => {
    const state = four("2v2");
    const game = new BalloonInflate();
    game.onInit(state);
    pumps(game, state, "c", 20);
    pumps(game, state, "d", 20);
    pumps(game, state, "a", 25);
    pumps(game, state, "b", 25);
    finish(game, state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.teams[0].teamIndex, 0);
    assert.equal(result.teams[0].teamScoreLabel, "POPPED");
    assert.equal(result.teams[0].isWinner, true);
    assert.equal(memberById(result, "a").scoreLabel, "POPPED");
    assert.equal(memberById(result, "b").scoreLabel, "POPPED");
    assert.equal(memberById(result, "a").scoreValue, 100);
    assert.equal(memberById(result, "b").scoreValue, 100);
    assert.equal(result.teams[1].isWinner, false);
    assert.ok(result.teams[1].teamScore > 0);
    assert.equal(memberById(result, "c").scoreLabel, "80%");
    assert.equal(memberById(result, "d").scoreLabel, "80%");
  });

  it("sums team totals on timeout when neither team has both players popped", () => {
    const state = four("2v2");
    const game = new BalloonInflate();
    game.onInit(state);
    pumps(game, state, "a", 25);
    pumps(game, state, "b", 2);
    pumps(game, state, "c", 10);
    pumps(game, state, "d", 10);
    finish(game, state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.teams[0].teamScoreLabel === "POPPED", false);
    assert.equal(result.teams[0].isWinner, true);
  });

  it("keeps BR popping as an immediate individual win", () => {
    const state = makeState({
      type: "BR",
      players: [
        { id: "a", name: "Ada" },
        { id: "b", name: "Bea" },
      ],
    });
    const game = new BalloonInflate();
    game.onInit(state);
    state.timer = 12;
    pumps(game, state, "a", 25);
    assert.equal(state.timer, 4);
    finish(game, state, {
      scores: { a: { score: 3, drinks: 0 }, b: { score: 0, drinks: 1 } },
      winners: ["a"],
      losers: ["b"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.leaderboard[0].scoreLabel, "POPPED");
    assert.equal(result.mode, undefined);
  });
});

describe("Screen Painting 2v2 both-finish", () => {
  function paintToFinish(game: ScreenPainting, state: LobbyState, id: string, advance: (ms: number) => void): void {
    const paint = (coverage: number) => game.onMessage(client(id), { action: "progress", coverage }, state);
    advance(200);
    paint(30);
    advance(200);
    paint(60);
    advance(200);
    paint(90);
    advance(200);
    paint(100);
    advance(300);
    game.onMessage(client(id), { action: "finished" }, state);
  }

  it("locks one finished player at 100% without ending the round", () => {
    const state = four("2v2");
    const game = new ScreenPainting();
    withClock((advance) => {
      game.onInit(state);
      state.timer = 15;
      paintToFinish(game, state, "a", advance);
    });
    assert.equal(state.timer, 15);
    assert.equal(player(state, "a").gameScore, 100);
    game.onMessage(client("a"), { action: "progress", coverage: 40 }, state);
    assert.equal(player(state, "a").gameScore, 100);
  });

  it("ends early when both teammates finish", () => {
    const state = four("2v2");
    const game = new ScreenPainting();
    withClock((advance) => {
      game.onInit(state);
      state.timer = 15;
      paintToFinish(game, state, "a", advance);
      paintToFinish(game, state, "b", advance);
    });
    assert.equal(state.timer, 1);
    finish(game, state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
  });

  it("compares combined coverage on timeout", () => {
    const state = four("2v2");
    player(state, "a").gameScore = 30;
    player(state, "b").gameScore = 30;
    player(state, "c").gameScore = 50;
    player(state, "d").gameScore = 20;
    finish(new ScreenPainting(), state, {
      scores: {
        a: { score: 0, drinks: 1 },
        b: { score: 0, drinks: 1 },
        c: { score: 3, drinks: 0 },
        d: { score: 3, drinks: 0 },
      },
      winners: ["c", "d"],
      losers: ["a", "b"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.teams[0].teamIndex, 1);
    assert.equal(result.teams[0].teamScore, 70);
  });
});

describe("Simon Says 2v2", () => {
  it("sums both teammates' rounds survived", () => {
    const state = four("2v2");
    player(state, "a").gameScore = 4;
    player(state, "b").gameScore = 1;
    player(state, "c").gameScore = 3;
    player(state, "d").gameScore = 1;
    player(state, "a").gameData = JSON.stringify({ winners: ["a"], activePlayers: [] });
    finish(new SimonSays(), state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.teams[0].teamScore, 5);
    assert.equal(result.teams[1].teamScore, 4);
    assert.equal(result.teams[0].teamScoreLabel, "Survived 5 Rounds");
    assert.equal(memberById(result, "a").scoreLabel, "4 Rounds");
    assert.equal(memberById(result, "b").scoreLabel, "1 Rounds");
    assert.equal(memberById(result, "c").scoreLabel, "3 Rounds");
    assert.equal(memberById(result, "d").scoreLabel, "1 Rounds");
  });

  it("ties both teams when combined rounds match above 0", () => {
    const state = four("2v2");
    player(state, "a").gameScore = 2;
    player(state, "b").gameScore = 2;
    player(state, "c").gameScore = 3;
    player(state, "d").gameScore = 1;
    finish(new SimonSays(), state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 3, drinks: 0 },
        d: { score: 3, drinks: 0 },
      },
      winners: ["a", "b", "c", "d"],
      losers: [],
      tiedIds: ["a", "b", "c", "d"],
    });
  });
});

describe("Perfection 2v2 both-finish", () => {
  function placeAll(game: Perfection, state: LobbyState, id: string): void {
    withClock((advance) => {
      repeat(16, () => {
        game.onMessage(client(id), { action: "place" }, state);
        advance(120);
      });
    });
  }

  it("locks one finished player at 16 without ending the round and ignores further places", () => {
    const state = four("2v2");
    const game = new Perfection();
    game.onInit(state);
    state.timer = 18;
    placeAll(game, state, "a");
    assert.equal(state.timer, 18);
    assert.equal(player(state, "a").gameScore, 16);
    const data = JSON.parse(player(state, "a").gameData);
    assert.equal(data.finished, false);
    assert.deepEqual(data.finishedPlayerIds, ["a"]);
    withClock((advance) => {
      repeat(3, () => {
        game.onMessage(client("a"), { action: "place" }, state);
        advance(120);
      });
      game.onMessage(client("b"), { action: "place" }, state);
    });
    assert.equal(player(state, "a").gameScore, 16);
    assert.equal(player(state, "b").gameScore, 1);
  });

  it("ends early when both teammates place all 16 shapes", () => {
    const state = four("2v2");
    const game = new Perfection();
    game.onInit(state);
    state.timer = 18;
    placeAll(game, state, "a");
    placeAll(game, state, "b");
    assert.equal(state.timer, 1);
    assert.equal(JSON.parse(player(state, "a").gameData).finished, true);
    finish(game, state, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.mode, "2v2");
    assert.equal(result.teams[0].teamIndex, 0);
    assert.equal(result.teams[0].teamScore, 32);
    assert.equal(result.teams[0].teamScoreLabel, "32 Matched");
    assert.equal(result.teams[0].isWinner, true);
    assert.equal(memberById(result, "a").scoreLabel, "16 Matched");
    assert.equal(memberById(result, "b").scoreValue, 16);
    assert.equal(result.leaderboard, undefined);
  });

  it("compares combined matched shapes on timeout, including ties", () => {
    const ahead = four("2v2");
    player(ahead, "a").gameScore = 10;
    player(ahead, "b").gameScore = 6;
    player(ahead, "c").gameScore = 9;
    player(ahead, "d").gameScore = 4;
    finish(new Perfection(), ahead, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 0, drinks: 1 },
        d: { score: 0, drinks: 1 },
      },
      winners: ["a", "b"],
      losers: ["c", "d"],
      tiedIds: [],
    });
    const aheadResult = parsed(ahead);
    assert.equal(aheadResult.teams[0].teamScore, 16);
    assert.equal(aheadResult.teams[0].teamScoreLabel, "16 Matched");
    assert.equal(aheadResult.teams[1].teamScore, 13);

    const tied = four("2v2");
    player(tied, "a").gameScore = 7;
    player(tied, "b").gameScore = 5;
    player(tied, "c").gameScore = 8;
    player(tied, "d").gameScore = 4;
    finish(new Perfection(), tied, {
      scores: {
        a: { score: 3, drinks: 0 },
        b: { score: 3, drinks: 0 },
        c: { score: 3, drinks: 0 },
        d: { score: 3, drinks: 0 },
      },
      winners: ["a", "b", "c", "d"],
      losers: [],
      tiedIds: ["a", "b", "c", "d"],
    });
  });

  it("keeps BR finishing as an immediate individual win", () => {
    const state = makeState({
      type: "BR",
      players: [
        { id: "a", name: "Ada" },
        { id: "b", name: "Bea" },
      ],
    });
    const game = new Perfection();
    game.onInit(state);
    state.timer = 12;
    placeAll(game, state, "a");
    assert.equal(state.timer, 1);
    finish(game, state, {
      scores: { a: { score: 3, drinks: 0 }, b: { score: 0, drinks: 1 } },
      winners: ["a"],
      losers: ["b"],
      tiedIds: [],
    });
    const result = parsed(state);
    assert.equal(result.leaderboard[0].scoreLabel, "16 Matched");
    assert.equal(result.mode, undefined);
  });
});

describe("2v2 game pool", () => {
  it("keeps only Hot Potato BR-only and allows Perfection as 2v2", () => {
    assert.deepEqual([...NON_2V2_CATEGORIES], ["Hot Potato"]);
  });
});
