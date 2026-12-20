import { CloseCode, matchMaker } from "@colyseus/core";
import {
  getRegisteredSession,
  unregisterSession,
  type OnlineSessionClient,
} from "./onlineSessionRegistry";

const ONLINE_ROOM_NAME = "online";

export const ACCOUNT_DELETED_EVENT = "account_deleted";
export const ACCOUNT_DELETED_CODE = "ACCOUNT_DELETED";
export const ACCOUNT_DELETED_MESSAGE = "Your account was deleted.";

export interface KickableOnlineRoom {
  kickOnlineUserForAccountDeletion?(userId: string): boolean;
  listOnlineUserIds?: () => string[];
}

export interface AccountKickDeps {
  getSession?: (userId: string) => { client: OnlineSessionClient; roomId: string } | undefined;
  listOnlineRooms?: () => Promise<Array<{ roomId: string }>>;
  getLocalRoom?: (roomId: string) => KickableOnlineRoom | undefined;
}

/**
 * Disconnect the signed-in player from any live `"online"` room before their
 * account rows are removed. A missing session is not an error.
 */
export async function kickOnlineUserForAccountDeletion(
  userId: string,
  deps: AccountKickDeps = {},
): Promise<boolean> {
  let kicked = false;
  const session = (deps.getSession ?? defaultGetSession)(userId);
  if (session) {
    disconnectClient(session.client);
    unregisterSession(userId, session.client);
    kicked = true;
  }

  try {
    const listings = await (deps.listOnlineRooms ?? listLiveOnlineRooms)();
    const getLocalRoom = deps.getLocalRoom ?? defaultGetLocalRoom;
    for (const listing of listings) {
      const room = getLocalRoom(listing.roomId);
      if (room?.kickOnlineUserForAccountDeletion?.(userId)) {
        kicked = true;
      }
    }
  } catch {
    // Tests and processes without a Colyseus matcher still delete the account.
  }

  return kicked;
}

function defaultGetSession(userId: string) {
  return getRegisteredSession(userId);
}

async function listLiveOnlineRooms(): Promise<Array<{ roomId: string }>> {
  const listings = await matchMaker.query({ name: ONLINE_ROOM_NAME });
  return listings.map((listing) => ({ roomId: listing.roomId }));
}

function defaultGetLocalRoom(roomId: string): KickableOnlineRoom | undefined {
  return matchMaker.getLocalRoomById(roomId) as KickableOnlineRoom | undefined;
}

function disconnectClient(client: OnlineSessionClient): void {
  try {
    client.send(ACCOUNT_DELETED_EVENT, {
      code: ACCOUNT_DELETED_CODE,
      message: ACCOUNT_DELETED_MESSAGE,
    });
  } catch {
    // The socket may already be gone.
  }
  try {
    client.leave(CloseCode.CONSENTED, ACCOUNT_DELETED_CODE);
  } catch {
    // Ignore disconnect errors so deletion can continue.
  }
}
