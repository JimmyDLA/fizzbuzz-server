import { matchMaker } from "@colyseus/core";

export interface RoomListingLike {
  clients?: number;
  roomId?: string;
}

export interface RoomStats {
  rooms: number;
  players: number;
}

export type RoomStatsProvider = () => RoomStats | Promise<RoomStats>;

export interface BroadcastableRoom {
  broadcast(type: string, message: unknown): void;
}

/** Sum live room listings into the counts reported by `GET /health`. */
export function aggregateRoomStats(listings: readonly RoomListingLike[]): RoomStats {
  let players = 0;
  for (const listing of listings) {
    players += Number(listing.clients) || 0;
  }
  return { rooms: listings.length, players };
}

/** Live Colyseus room and player counts. Requires a constructed game server. */
export async function queryLiveRoomStats(): Promise<RoomStats> {
  const listings = await matchMaker.query({});
  return aggregateRoomStats(listings);
}

/** Local room instances for the current process, used to warn players on shutdown. */
export async function listLocalRooms(): Promise<BroadcastableRoom[]> {
  const listings = await matchMaker.query({});
  const rooms: BroadcastableRoom[] = [];
  for (const listing of listings) {
    const room = matchMaker.getLocalRoomById(listing.roomId);
    if (room) rooms.push(room);
  }
  return rooms;
}
