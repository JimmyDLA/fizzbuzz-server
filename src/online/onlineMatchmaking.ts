import { ErrorCode, ServerError, matchMaker } from "@colyseus/core";
import { ONLINE_ROOM_NAME } from "../rooms/OnlineRoom";
import { MAX_ROOM_PLAYERS } from "../rooms/connectedPlayers";
import {
  extractOnlineAccessToken,
  verifyOnlineJoinAuth,
  type OnlineJoinAuthRequest,
} from "./onlineAuth";
import {
  resolveModerationStore,
  type ModerationStore,
} from "./moderationStore";

interface OnlineRoomListing {
  roomId: string;
  clients?: number;
  locked?: boolean;
  maxClients?: number;
}

interface OccupantSource {
  listOnlineUserIds?: () => string[];
}

type InvokeMethod = (
  method: string,
  roomName: string,
  clientOptions?: Record<string, unknown>,
  authOptions?: unknown,
) => Promise<unknown>;

let installed = false;
let storeOverride: ModerationStore | null = null;

export function setMatchmakingModerationStoreForTests(store: ModerationStore | null): void {
  storeOverride = store;
}

export function installOnlineBlockMatchmaking(): void {
  if (installed) return;
  installed = true;

  const controller = matchMaker.controller;
  const original = controller.invokeMethod.bind(controller) as InvokeMethod;
  controller.invokeMethod = async function (
    method: string,
    roomName: string,
    clientOptions: Record<string, unknown> = {},
    authOptions?: unknown,
  ) {
    if ((method === "joinOrCreate" || method === "join") && roomName === ONLINE_ROOM_NAME) {
      try {
        const reservation = await tryBlockAwareOnlineMatchmake(
          method,
          clientOptions,
          authOptions,
        );
        if (reservation) return reservation;
      } catch (error) {
        if (error instanceof ServerError) throw error;
        // Best-effort: fall back to default matchmaking when avoidance cannot run.
      }
    }
    return original(method, roomName, clientOptions, authOptions);
  } as typeof controller.invokeMethod;
}

export async function tryBlockAwareOnlineMatchmake(
  method: "joinOrCreate" | "join",
  clientOptions: Record<string, unknown>,
  authOptions: unknown,
  deps: {
    store?: ModerationStore;
    verifyUserId?: (request: OnlineJoinAuthRequest) => Promise<string>;
    listRooms?: () => Promise<OnlineRoomListing[]>;
    occupantsForRoom?: (roomId: string) => string[];
    joinRoom?: (roomId: string) => Promise<unknown>;
    createRoom?: () => Promise<unknown>;
  } = {},
): Promise<unknown | null> {
  const userId = await resolveJoiningUserId(clientOptions, authOptions, deps.verifyUserId);
  if (!userId) return null;

  const blocked = await loadBlockedCounterparties(userId, deps.store);
  if (!blocked || blocked.size === 0) return null;

  const rooms = (deps.listRooms ?? listOpenOnlineRooms)();
  const listings = await rooms;
  const occupantsForRoom = deps.occupantsForRoom ?? readRoomOccupants;
  const eligible = listings
    .filter((room) => isJoinableListing(room))
    .filter((room) => !roomConflicts(occupantsForRoom(room.roomId), userId, blocked))
    .sort((left, right) => (right.clients ?? 0) - (left.clients ?? 0));

  const joinRoom = deps.joinRoom ?? ((roomId: string) =>
    matchMaker.joinById(roomId, clientOptions, authOptions as never));
  const createRoom = deps.createRoom ?? (() =>
    matchMaker.create(ONLINE_ROOM_NAME, clientOptions, authOptions as never));

  for (const room of eligible) {
    try {
      return await joinRoom(room.roomId);
    } catch {
      // Room filled or disposed between query and join; try the next one.
    }
  }

  if (method === "join") {
    throw new ServerError(
      ErrorCode.MATCHMAKE_INVALID_CRITERIA,
      "no rooms found with provided criteria",
    );
  }

  try {
    return await createRoom();
  } catch {
    return null;
  }
}

async function resolveJoiningUserId(
  clientOptions: Record<string, unknown>,
  authOptions: unknown,
  verifyUserId?: (request: OnlineJoinAuthRequest) => Promise<string>,
): Promise<string | null> {
  const request = joinRequestFromMatchmake(clientOptions, authOptions);
  if (!extractOnlineAccessToken(request)) return null;
  try {
    if (verifyUserId) return await verifyUserId(request);
    const auth = await verifyOnlineJoinAuth(request);
    return auth.userId;
  } catch {
    return null;
  }
}

async function loadBlockedCounterparties(
  userId: string,
  store?: ModerationStore,
): Promise<Set<string> | null> {
  try {
    const resolved = store ?? storeOverride ?? resolveModerationStore();
    const relations = await resolved.listBlockRelations(userId);
    const blocked = new Set<string>();
    for (const relation of relations) {
      if (relation.blockerId === userId) blocked.add(relation.blockedUserId);
      if (relation.blockedUserId === userId) blocked.add(relation.blockerId);
    }
    return blocked;
  } catch {
    return null;
  }
}

async function listOpenOnlineRooms(): Promise<OnlineRoomListing[]> {
  const listings = await matchMaker.query({ name: ONLINE_ROOM_NAME });
  return listings.map((listing) => ({
    roomId: listing.roomId,
    clients: listing.clients,
    locked: listing.locked,
    maxClients: listing.maxClients,
  }));
}

function readRoomOccupants(roomId: string): string[] {
  const room = matchMaker.getLocalRoomById(roomId) as OccupantSource | undefined;
  return room?.listOnlineUserIds?.() ?? [];
}

function isJoinableListing(room: OnlineRoomListing): boolean {
  if (room.locked) return false;
  const maxClients = room.maxClients ?? MAX_ROOM_PLAYERS;
  return (room.clients ?? 0) < maxClients;
}

function roomConflicts(occupants: string[], userId: string, blocked: Set<string>): boolean {
  return occupants.some((occupantId) => occupantId !== userId && blocked.has(occupantId));
}

function joinRequestFromMatchmake(
  clientOptions: Record<string, unknown>,
  authOptions: unknown,
): OnlineJoinAuthRequest {
  const context = authOptions && typeof authOptions === "object"
    ? authOptions as OnlineJoinAuthRequest["context"]
    : undefined;
  return {
    options: clientOptions,
    context,
    token: context?.token,
    headers: context?.headers,
  };
}
