import type { Server } from "@colyseus/core";
import { installOnlineBlockMatchmaking } from "../online/onlineMatchmaking";
import { LobbyRoom } from "./LobbyRoom";
import { OnlineRoom, ONLINE_ROOM_NAME } from "./OnlineRoom";
import { PracticeRoom } from "./PracticeRoom";

/**
 * Room types shared by the live process and matchmaking tests.
 * `online` sorts by client count so `joinOrCreate("online")` fills the
 * fullest open room. Party `lobby` rooms are a different name and are never
 * selected by that query.
 */
export function registerGameRooms(gameServer: Server): void {
  installOnlineBlockMatchmaking();
  gameServer.define("lobby", LobbyRoom);
  gameServer.define("practice_room", PracticeRoom);
  gameServer.define(ONLINE_ROOM_NAME, OnlineRoom).sortBy({ clients: -1 });
}
