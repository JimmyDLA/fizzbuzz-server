import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CloseCode, type Client } from "@colyseus/core";
import { HAND_CAP, LobbyRoom } from "../src/rooms/LobbyRoom";
import {
  GAME_OVER_EVENT,
  type PodiumSeat,
  type RankedPlayer,
  type Standing,
  buildPodium,
  buildStandings,
} from "../src/rooms/matchLength";
import { Player } from "../src/rooms/schema/LobbyState";

/**
 * Podium is the place 1–3 slice of standings, with the old field names.
 * `playerId` is `sessionId`. `score` is `points`. Order matches.
 */
function podiumFromStandings(standings: readonly Standing[]): PodiumSeat[] {
  return standings
    .filter((row) => row.place <= 3)
    .map((row) => ({
      place: row.place,
      playerId: row.sessionId,
      name: row.name,
      score: row.points,
    }));
}

function assertPodiumAgrees(players: readonly RankedPlayer[]): Standing[] {
  const standings = buildStandings(players);
  assert.deepEqual(buildPodium(players), podiumFromStandings(standings));
  const places = standings.map((row) => row.place);
  assert.deepEqual([...places].sort((a, b) => a - b), places);
  const countByPlace = new Map<number, number>();
  for (const row of standings) {
    countByPlace.set(row.place, (countByPlace.get(row.place) ?? 0) + 1);
  }
  for (let index = 1; index < standings.length; index += 1) {
    const previous = standings[index - 1];
    const row = standings[index];
    if (previous.place === row.place) {
      assert.equal(previous.points, row.points);
      assert.ok(previous.sessionId < row.sessionId);
    } else {
      assert.ok(previous.points > row.points);
      assert.equal(row.place, index + 1);
    }
  }
  for (const row of standings) {
    assert.equal(row.tied, (countByPlace.get(row.place) ?? 0) > 1, row.sessionId);
  }
  return standings;
}

describe("final standings", () => {
  it("ranks 2 players by points", () => {
    const standings = assertPodiumAgrees([
      { id: "bea", name: "Bea", score: 2 },
      { id: "ada", name: "Ada", score: 8 },
    ]);
    assert.deepEqual(standings, [
      { sessionId: "ada", name: "Ada", points: 8, place: 1, tied: false },
      { sessionId: "bea", name: "Bea", points: 2, place: 2, tied: false },
    ]);
  });

  it("ranks 3 players and skips a place after a tie for 1st", () => {
    const standings = assertPodiumAgrees([
      { id: "cal", name: "Cal", score: 4 },
      { id: "bea", name: "Bea", score: 9 },
      { id: "ada", name: "Ada", score: 9 },
    ]);
    assert.deepEqual(standings, [
      { sessionId: "ada", name: "Ada", points: 9, place: 1, tied: true },
      { sessionId: "bea", name: "Bea", points: 9, place: 1, tied: true },
      { sessionId: "cal", name: "Cal", points: 4, place: 3, tied: false },
    ]);
    assert.equal(podiumFromStandings(standings).length, 3);
  });

  it("ranks 8 players, with a tie for 1st and a tie in the middle", () => {
    const players: RankedPlayer[] = [
      { id: "uma", name: "Uma", score: 0 },
      { id: "nina", name: "Nina", score: 30 },
      { id: "sam", name: "Sam", score: 10 },
      { id: "omar", name: "Omar", score: 30 },
      { id: "tia", name: "Tia", score: 4 },
      { id: "pia", name: "Pia", score: 20 },
      { id: "rae", name: "Rae", score: 10 },
      { id: "quin", name: "Quin", score: 10 },
    ];
    const standings = assertPodiumAgrees(players);
    assert.equal(standings.length, 8);
    assert.deepEqual(standings, [
      { sessionId: "nina", name: "Nina", points: 30, place: 1, tied: true },
      { sessionId: "omar", name: "Omar", points: 30, place: 1, tied: true },
      { sessionId: "pia", name: "Pia", points: 20, place: 3, tied: false },
      { sessionId: "quin", name: "Quin", points: 10, place: 4, tied: true },
      { sessionId: "rae", name: "Rae", points: 10, place: 4, tied: true },
      { sessionId: "sam", name: "Sam", points: 10, place: 4, tied: true },
      { sessionId: "tia", name: "Tia", points: 4, place: 7, tied: false },
      { sessionId: "uma", name: "Uma", points: 0, place: 8, tied: false },
    ]);
    assert.deepEqual(podiumFromStandings(standings).map((seat) => seat.playerId), [
      "nina",
      "omar",
      "pia",
    ]);
    assert.ok(standings.some((row) => row.place === 4));
    assert.ok(!podiumFromStandings(standings).some((seat) => seat.place === 4));
  });

  it("breaks a tie for 1st by session id, not by name", () => {
    const standings = assertPodiumAgrees([
      { id: "m", name: "Amy", score: 5 },
      { id: "a", name: "Zoe", score: 5 },
    ]);
    assert.deepEqual(standings.map((row) => row.sessionId), ["a", "m"]);
    assert.deepEqual(standings.map((row) => row.place), [1, 1]);
  });

  it("breaks a middle tie by session id and skips the next place", () => {
    const standings = assertPodiumAgrees([
      { id: "d", name: "Dee", score: 1 },
      { id: "c", name: "Zoe", score: 4 },
      { id: "b", name: "Amy", score: 4 },
      { id: "a", name: "Ada", score: 9 },
    ]);
    assert.deepEqual(standings, [
      { sessionId: "a", name: "Ada", points: 9, place: 1, tied: false },
      { sessionId: "b", name: "Amy", points: 4, place: 2, tied: true },
      { sessionId: "c", name: "Zoe", points: 4, place: 2, tied: true },
      { sessionId: "d", name: "Dee", points: 1, place: 4, tied: false },
    ]);
  });

  it("ranks an all-zero board as one tie for 1st, ordered by session id", () => {
    const solo = assertPodiumAgrees([{ id: "a", name: "Ada", score: 0 }]);
    assert.deepEqual(solo, [
      { sessionId: "a", name: "Ada", points: 0, place: 1, tied: false },
    ]);

    const two = assertPodiumAgrees([
      { id: "b", name: "Bea", score: 0 },
      { id: "a", name: "Ada", score: 0 },
    ]);
    assert.deepEqual(two.map((row) => row.place), [1, 1]);
    assert.ok(two.every((row) => row.tied));

    const three = assertPodiumAgrees([
      { id: "c", name: "Cal", score: 0 },
      { id: "a", name: "Ada", score: 0 },
      { id: "b", name: "Bea", score: 0 },
    ]);
    assert.deepEqual(three.map((row) => ({ sessionId: row.sessionId, place: row.place, points: row.points })), [
      { sessionId: "a", place: 1, points: 0 },
      { sessionId: "b", place: 1, points: 0 },
      { sessionId: "c", place: 1, points: 0 },
    ]);
    assert.equal(podiumFromStandings(three).length, 3);

    const eight = assertPodiumAgrees(
      ["h", "a", "e", "c", "g", "b", "f", "d"].map((id) => ({ id, name: id.toUpperCase(), score: 0 })),
    );
    assert.equal(eight.length, 8);
    assert.deepEqual(eight.map((row) => row.sessionId), ["a", "b", "c", "d", "e", "f", "g", "h"]);
    assert.ok(eight.every((row) => row.place === 1 && row.points === 0));
    // Place 1 is on the podium, so an all-zero match puts every seat on both lists.
    assert.equal(podiumFromStandings(eight).length, 8);
    assert.deepEqual(
      podiumFromStandings(eight).map((seat) => seat.playerId),
      eight.map((row) => row.sessionId),
    );
  });

  it("recomputes places from the seats that remain after a leave", () => {
    const seated = assertPodiumAgrees([
      { id: "ada", name: "Ada", score: 10 },
      { id: "bea", name: "Bea", score: 10 },
      { id: "cal", name: "Cal", score: 7 },
    ]);
    assert.deepEqual(seated.map((row) => row.place), [1, 1, 3]);

    const afterLeave = assertPodiumAgrees([
      { id: "bea", name: "Bea", score: 10 },
      { id: "cal", name: "Cal", score: 7 },
    ]);
    assert.deepEqual(afterLeave, [
      { sessionId: "bea", name: "Bea", points: 10, place: 1, tied: false },
      { sessionId: "cal", name: "Cal", points: 7, place: 2, tied: false },
    ]);
  });
});

interface SentMessage {
  type: string;
  payload: unknown;
}

interface FakeClient {
  sessionId: string;
  sent: SentMessage[];
  send(type: string, payload: unknown): void;
  enqueueRaw(): void;
  reconnectionToken?: string;
}

function bootRoom(): { room: LobbyRoom; broadcasts: SentMessage[] } {
  const room = new LobbyRoom();
  room.onCreate({});
  const broadcasts: SentMessage[] = [];
  room.broadcast = ((type: string, payload?: unknown) => {
    broadcasts.push({ type, payload });
  }) as LobbyRoom["broadcast"];
  room.disconnect = (() => Promise.resolve()) as LobbyRoom["disconnect"];
  return { room, broadcasts };
}

function addPlayer(
  room: LobbyRoom,
  id: string,
  options: { name?: string; host?: boolean; score?: number } = {},
): FakeClient {
  const player = new Player();
  player.id = id;
  player.name = options.name ?? id;
  player.isHost = options.host ?? false;
  player.isConnected = true;
  player.score = options.score ?? 0;
  room.state.players.set(id, player);

  const client: FakeClient = {
    sessionId: id,
    sent: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    enqueueRaw() {},
  };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  return client;
}

function emit(room: LobbyRoom, type: string, client: FakeClient, message?: unknown): void {
  const events = (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents;
  events.emit(type, client, message);
}

function ready(room: LobbyRoom, client: FakeClient): void {
  const player = room.state.players.get(client.sessionId);
  while (player?.pendingDiscard && player.cards.length > HAND_CAP) {
    emit(room, "discard_card", client, { cardIndex: player.cards.length - 1 });
  }
  emit(room, "ready", client, { isReady: true });
}

function playToResolution(room: LobbyRoom, clients: FakeClient[]): void {
  assert.equal(room.state.standings.length, 0);
  assert.equal(room.state.podium.length, 0);
  for (const client of clients) ready(room, client);
  assert.equal(room.state.phase, "chart");
  for (const client of clients) {
    const player = room.state.players.get(client.sessionId);
    if (player?.isConnected) ready(room, client);
  }
  assert.equal(room.state.phase, "wheel");
  assert.equal(room.state.standings.length, 0);
  assert.equal(room.state.hostPlayerId, "");
  room.startResolutionPhase();
  assert.equal(room.state.phase, "resolution");
  assert.equal(room.state.standings.length, 0);
  assert.equal(room.state.hostPlayerId, "");
}

function readyOut(room: LobbyRoom, clients: FakeClient[]): void {
  for (const id of room.state.selectedPlayers.toArray()) {
    const player = room.state.players.get(id);
    if (!player?.isConnected) continue;
    const client = clients.find((entry) => entry.sessionId === id);
    assert.ok(client);
    ready(room, client);
    if (room.state.phase !== "resolution") return;
  }
}

function standingsFromState(room: LobbyRoom): Standing[] {
  return room.state.standings.toArray().map((entry) => ({
    sessionId: entry.sessionId,
    name: entry.name,
    points: entry.points,
    place: entry.place,
    tied: entry.tied,
  }));
}

function podiumFromState(room: LobbyRoom): PodiumSeat[] {
  return room.state.podium.toArray().map((entry) => ({
    place: entry.place,
    playerId: entry.playerId,
    name: entry.name,
    score: entry.score,
  }));
}

function beginGrace(room: LobbyRoom, client: FakeClient): Promise<unknown> {
  client.reconnectionToken = `${client.sessionId}-grace`;
  return room.onLeave(client as unknown as Client, 1006);
}

async function finishGrace(room: LobbyRoom, client: FakeClient, pending: Promise<unknown>): Promise<void> {
  const internal = room as unknown as {
    _reconnections: Record<string, [string, { reject: (value: unknown) => void }]>;
    _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
    _autoDisposeTimeout?: ReturnType<typeof setTimeout>;
  };
  const timer = internal._reservedSeatTimeouts?.[client.sessionId];
  if (timer) clearTimeout(timer);
  const entry = internal._reconnections[client.reconnectionToken ?? ""];
  assert.ok(entry, "grace reservation was not armed");
  entry[1].reject(false);
  await pending;
  if (internal._autoDisposeTimeout) clearTimeout(internal._autoDisposeTimeout);
}

function assertPublished(
  room: LobbyRoom,
  broadcasts: SentMessage[],
  standings: Standing[],
  hostPlayerId: string,
): void {
  assert.equal(room.state.phase, "gameover");
  assert.equal(room.state.hostPlayerId, hostPlayerId);
  assert.deepEqual(standingsFromState(room), standings);
  assert.deepEqual(podiumFromState(room), podiumFromStandings(standings));
  const events = broadcasts.filter((entry) => entry.type === GAME_OVER_EVENT);
  assert.equal(events.length, 1);
  const payload = events[0].payload as {
    podium: PodiumSeat[];
    standings: Standing[];
    hostPlayerId: string;
  };
  assert.deepEqual(payload.standings, standings);
  assert.equal(payload.hostPlayerId, hostPlayerId);
  assert.deepEqual(payload.podium, podiumFromStandings(standings));
  assert.deepEqual(payload.podium, podiumFromState(room));
}

describe("game over publishes standings", { concurrency: 1 }, () => {
  it("publishes 2 players, matching YOU by session id rather than name", () => {
    const { room, broadcasts } = bootRoom();
    room.state.totalRounds = 1;
    const clients = [
      addPlayer(room, "sess-ada", { name: "Ada", host: true, score: 8 }),
      addPlayer(room, "sess-bea", { name: "Ada", score: 2 }),
    ];
    playToResolution(room, clients);
    readyOut(room, clients);
    assertPublished(room, broadcasts, [
      { sessionId: "sess-ada", name: "Ada", points: 8, place: 1, tied: false },
      { sessionId: "sess-bea", name: "Ada", points: 2, place: 2, tied: false },
    ], "sess-ada");
  });

  it("publishes 3 players with a tie for 1st", () => {
    const { room, broadcasts } = bootRoom();
    room.state.totalRounds = 1;
    const clients = [
      addPlayer(room, "cal", { name: "Cal", score: 4 }),
      addPlayer(room, "ada", { name: "Ada", host: true, score: 9 }),
      addPlayer(room, "bea", { name: "Bea", score: 9 }),
    ];
    playToResolution(room, clients);
    readyOut(room, clients);
    assertPublished(room, broadcasts, [
      { sessionId: "ada", name: "Ada", points: 9, place: 1, tied: true },
      { sessionId: "bea", name: "Bea", points: 9, place: 1, tied: true },
      { sessionId: "cal", name: "Cal", points: 4, place: 3, tied: false },
    ], "ada");
  });

  it("publishes 8 players, keeps a grace seat, and drops a consented leave", async () => {
    const { room, broadcasts } = bootRoom();
    room.state.totalRounds = 1;
    const scores: Record<string, number> = {
      nina: 30,
      omar: 30,
      pia: 20,
      quin: 10,
      rae: 10,
      sam: 10,
      tia: 4,
      uma: 0,
    };
    const ids = ["nina", "omar", "pia", "quin", "rae", "sam", "tia", "uma"];
    const clients = ids.map((id, index) => addPlayer(room, id, {
      name: id[0].toUpperCase() + id.slice(1),
      host: index === 0,
      score: scores[id],
    }));
    playToResolution(room, clients);

    const uma = clients.find((client) => client.sessionId === "uma");
    const tia = clients.find((client) => client.sessionId === "tia");
    assert.ok(uma && tia);
    await room.onLeave(uma as unknown as Client, CloseCode.CONSENTED);
    assert.equal(room.state.players.has("uma"), false);
    assert.equal(room.state.phase, "resolution");
    const grace = beginGrace(room, tia);
    try {
      assert.equal(room.state.players.get("tia")?.isConnected, false);
      assert.equal(room.state.players.has("tia"), true);

      readyOut(room, clients);
      assertPublished(room, broadcasts, [
        { sessionId: "nina", name: "Nina", points: 30, place: 1, tied: true },
        { sessionId: "omar", name: "Omar", points: 30, place: 1, tied: true },
        { sessionId: "pia", name: "Pia", points: 20, place: 3, tied: false },
        { sessionId: "quin", name: "Quin", points: 10, place: 4, tied: true },
        { sessionId: "rae", name: "Rae", points: 10, place: 4, tied: true },
        { sessionId: "sam", name: "Sam", points: 10, place: 4, tied: true },
        { sessionId: "tia", name: "Tia", points: 4, place: 7, tied: false },
      ], "nina");
      assert.ok(!standingsFromState(room).some((row) => row.sessionId === "uma"));
      assert.equal(podiumFromState(room).length, 3);
    } finally {
      await finishGrace(room, tia, grace);
    }
  });

  it("publishes an all-zero board of 8 as a shared 1st place", () => {
    const { room, broadcasts } = bootRoom();
    room.state.totalRounds = 1;
    const ids = ["h", "a", "e", "c", "g", "b", "f", "d"];
    const clients = ids.map((id, index) => addPlayer(room, id, {
      name: `Player ${id}`,
      host: index === 0,
      score: 0,
    }));
    playToResolution(room, clients);
    readyOut(room, clients);
    const standings = ids.slice().sort().map((id) => ({
      sessionId: id,
      name: `Player ${id}`,
      points: 0,
      place: 1,
      tied: true,
    }));
    assertPublished(room, broadcasts, standings, "h");
    assert.equal(room.state.podium.length, 8);
    assert.ok(podiumFromState(room).every((seat) => seat.place === 1 && seat.score === 0));
  });

  it("names the connected host after the original host drops", async () => {
    const { room, broadcasts } = bootRoom();
    room.state.totalRounds = 1;
    const clients = [
      addPlayer(room, "ada", { name: "Ada", host: true, score: 3 }),
      addPlayer(room, "bea", { name: "Bea", score: 9 }),
      addPlayer(room, "cal", { name: "Cal", score: 1 }),
    ];
    playToResolution(room, clients);
    const grace = beginGrace(room, clients[0]);
    try {
      assert.equal(room.state.players.get("ada")?.isConnected, false);
      assert.equal(room.state.players.get("ada")?.isHost, false);
      assert.equal(room.state.players.get("bea")?.isHost, true);
      readyOut(room, clients);
      assertPublished(room, broadcasts, [
        { sessionId: "bea", name: "Bea", points: 9, place: 1, tied: false },
        { sessionId: "ada", name: "Ada", points: 3, place: 2, tied: false },
        { sessionId: "cal", name: "Cal", points: 1, place: 3, tied: false },
      ], "bea");
    } finally {
      await finishGrace(room, clients[0], grace);
    }
  });
});
