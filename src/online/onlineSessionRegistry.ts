/**
 * One signed-in account may occupy one online room at a time.
 * A second join replaces the previous session so a device switch is never locked out
 * and never creates two players for the same user.
 */

export const SESSION_REPLACED_EVENT = "session_replaced";
export const SESSION_REPLACED_CODE = "SESSION_REPLACED";
export const SESSION_REPLACED_CLOSE_CODE = 4001;
export const SESSION_REPLACED_MESSAGE = "Signed in from another device.";

export interface OnlineSessionClient {
  sessionId: string;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
}

export interface OnlineSessionRecord {
  userId: string;
  client: OnlineSessionClient;
  roomId: string;
}

const sessions = new Map<string, OnlineSessionRecord>();

export function registerSession(userId: string, client: OnlineSessionClient, roomId: string): void {
  const existing = sessions.get(userId);
  if (existing && existing.client !== client) {
    replaceSession(existing.client);
  }
  sessions.set(userId, { userId, client, roomId });
}

export function unregisterSession(userId: string, client: OnlineSessionClient): void {
  const existing = sessions.get(userId);
  if (!existing) return;
  // A kicked client's onLeave must not drop the replacement session.
  if (existing.client !== client) return;
  sessions.delete(userId);
}

export function getRegisteredSession(userId: string): OnlineSessionRecord | undefined {
  return sessions.get(userId);
}

export function clearOnlineSessionRegistry(): void {
  sessions.clear();
}

function replaceSession(oldClient: OnlineSessionClient): void {
  try {
    oldClient.send(SESSION_REPLACED_EVENT, {
      code: SESSION_REPLACED_CODE,
      message: SESSION_REPLACED_MESSAGE,
    });
  } catch {
    // The old socket may already be gone; still kick and register the new client.
  }
  try {
    oldClient.leave(SESSION_REPLACED_CLOSE_CODE, SESSION_REPLACED_CODE);
  } catch {
    // Ignore disconnect errors so the new join can proceed.
  }
}
