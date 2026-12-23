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

/** How long a connected online player may stay un-ready before an idle kick. */
export const ONLINE_READY_DEADLINE_MS = 45_000;

/** Application close code for an idle ready-up kick (`4011–4999`). */
export const ONLINE_IDLE_KICK_CODE = 4011;

export const ONLINE_IDLE_KICK_REASON = "idle";

export const ONLINE_IDLE_KICK_MESSAGE = "You were removed for not readying up";

/** Idle kicks inside the strike window that trigger a re-queue cooldown. */
export const ONLINE_IDLE_STRIKE_LIMIT = 3;

/** Window used to count idle-kick strikes. */
export const ONLINE_IDLE_STRIKE_WINDOW_MS = 10 * 60 * 1000;

/** How long a player must wait to re-queue after hitting the idle strike limit. */
export const ONLINE_REQUEUE_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Reconnect grace during online ready-up / lobby.
 * Party rooms keep their own 120s grace.
 */
export const ONLINE_READY_DISCONNECT_GRACE_SEC = 15;

/** In-match reconnect grace after the lobby. Party rooms stay at 120s. */
export const ONLINE_IN_MATCH_RECONNECT_GRACE_SEC = 30;

/** Timeout on in-match "Ready to Spin" and "Ready to Play" gates. */
export const ONLINE_READY_GATE_AUTO_READY_MS = 15_000;

/** Consecutive auto-ready rounds that remove an AFK player. */
export const ONLINE_AFK_AUTO_READY_STRIKE_LIMIT = 3;

/** Mid-match connected floor. Below this, the online match ends early to the podium. */
export const ONLINE_MIN_IN_MATCH_PLAYERS = 3;

/** Application close code for an in-match AFK removal (`4011–4999`). */
export const ONLINE_AFK_KICK_CODE = 4012;

export const ONLINE_AFK_KICK_REASON = "afk";

export const ONLINE_AFK_KICK_MESSAGE = "You were removed for being AFK";

export const IDLE_KICK_EVENT = "idle_kick";

export const AFK_KICK_EVENT = "afk_kick";

export const REQUEUE_COOLDOWN_CODE = "REQUEUE_COOLDOWN";
