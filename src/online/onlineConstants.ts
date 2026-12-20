import { MAX_ROOM_PLAYERS } from "../rooms/connectedPlayers";

/** Online rooms start at 3 connected players. */
export const MIN_ONLINE_CONNECTED_PLAYERS = 3;

/** Online rooms cap at the same 12 seats as party lobbies. */
export const MAX_ONLINE_PLAYERS = MAX_ROOM_PLAYERS;

/** Ready-up countdown for 3–11 connected players who are all ready. */
export const ONLINE_START_COUNTDOWN_MS = 5000;

/** Shorter countdown when the room is full (12) and every connected player is ready. */
export const ONLINE_FULL_ROOM_COUNTDOWN_MS = 3000;

/** Broadcast when a running ready-up countdown is aborted. Payload: `{ reason: string }`. */
export const COUNTDOWN_CANCELLED_EVENT = "countdown_cancelled";

export const COUNTDOWN_CANCEL_NEW_PLAYER = "A new player joined";
export const COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS = "Waiting for more players";

export function countdownCancelNotReadyReason(displayName: string): string {
  return `${displayName} is not ready`;
}

export function onlineStartCountdownMs(connectedCount: number): number {
  return connectedCount >= MAX_ONLINE_PLAYERS
    ? ONLINE_FULL_ROOM_COUNTDOWN_MS
    : ONLINE_START_COUNTDOWN_MS;
}
