export const DELETED_PLAYER_DISPLAY_NAME = "Deleted player";

export interface AccountMatchPlayerRow {
  matchId: string;
  userId: string | null;
  displayName: string | null;
}

export interface AccountDeletionStore {
  anonymizeMatchHistory(userId: string): Promise<void>;
  deleteOwnedRows(userId: string): Promise<void>;
  deleteAuthUser(userId: string): Promise<void>;
}

export interface AccountDeletionStoreDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  store?: AccountDeletionStore;
}

export class AccountDeletionStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "AccountDeletionStoreError";
    this.code = code;
    this.status = status;
  }
}

interface MemoryAccountState {
  matchPlayers: AccountMatchPlayerRow[];
  matchWinners: Map<string, string | null>;
  reports: Array<{ reporterId: string; reportedUserId: string }>;
  blocks: Array<{ blockerId: string; blockedUserId: string }>;
  friendships: Array<{ requesterId: string; addresseeId: string }>;
  stats: Set<string>;
  bans: Set<string>;
  profiles: Set<string>;
  authUsers: Set<string>;
}

const memoryState: MemoryAccountState = emptyMemoryState();

let storeOverride: AccountDeletionStore | null = null;
let memoryStore: AccountDeletionStore | null = null;

function emptyMemoryState(): MemoryAccountState {
  return {
    matchPlayers: [],
    matchWinners: new Map(),
    reports: [],
    blocks: [],
    friendships: [],
    stats: new Set(),
    bans: new Set(),
    profiles: new Set(),
    authUsers: new Set(),
  };
}

export function resetAccountDeletionStoreForTests(): void {
  memoryState.matchPlayers = [];
  memoryState.matchWinners = new Map();
  memoryState.reports = [];
  memoryState.blocks = [];
  memoryState.friendships = [];
  memoryState.stats = new Set();
  memoryState.bans = new Set();
  memoryState.profiles = new Set();
  memoryState.authUsers = new Set();
  storeOverride = null;
  memoryStore = null;
}

export function setAccountDeletionStoreForTests(store: AccountDeletionStore | null): void {
  storeOverride = store;
}

export function seedMemoryAccountForTests(input: {
  userId: string;
  matchId?: string;
  displayName?: string;
  opponentId?: string;
  opponentName?: string;
}): void {
  memoryState.profiles.add(input.userId);
  memoryState.stats.add(input.userId);
  memoryState.authUsers.add(input.userId);
  memoryState.bans.add(input.userId);
  if (input.opponentId) {
    memoryState.profiles.add(input.opponentId);
    memoryState.stats.add(input.opponentId);
    memoryState.authUsers.add(input.opponentId);
    memoryState.blocks.push({ blockerId: input.userId, blockedUserId: input.opponentId });
    memoryState.friendships.push({ requesterId: input.userId, addresseeId: input.opponentId });
    memoryState.reports.push({ reporterId: input.userId, reportedUserId: input.opponentId });
  }
  if (input.matchId) {
    memoryState.matchWinners.set(input.matchId, input.userId);
    memoryState.matchPlayers.push({
      matchId: input.matchId,
      userId: input.userId,
      displayName: input.displayName ?? "Ada",
    });
    if (input.opponentId) {
      memoryState.matchPlayers.push({
        matchId: input.matchId,
        userId: input.opponentId,
        displayName: input.opponentName ?? "Bea",
      });
    }
  }
}

export function readMemoryAccountStateForTests(): {
  matchPlayers: AccountMatchPlayerRow[];
  matchWinners: Record<string, string | null>;
  reports: Array<{ reporterId: string; reportedUserId: string }>;
  blocks: Array<{ blockerId: string; blockedUserId: string }>;
  friendships: Array<{ requesterId: string; addresseeId: string }>;
  stats: string[];
  bans: string[];
  profiles: string[];
  authUsers: string[];
} {
  return {
    matchPlayers: memoryState.matchPlayers.map((row) => ({ ...row })),
    matchWinners: Object.fromEntries(memoryState.matchWinners),
    reports: memoryState.reports.map((row) => ({ ...row })),
    blocks: memoryState.blocks.map((row) => ({ ...row })),
    friendships: memoryState.friendships.map((row) => ({ ...row })),
    stats: [...memoryState.stats],
    bans: [...memoryState.bans],
    profiles: [...memoryState.profiles],
    authUsers: [...memoryState.authUsers],
  };
}

export function hasSupabaseAccountConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

export function resolveAccountDeletionStore(
  deps: AccountDeletionStoreDeps = {},
): AccountDeletionStore {
  if (deps.store) return deps.store;
  if (storeOverride) return storeOverride;
  const env = deps.env ?? process.env;
  if (hasSupabaseAccountConfig(env)) {
    return createSupabaseAccountDeletionStore(env, deps.fetchImpl ?? fetch);
  }
  if ((env.NODE_ENV ?? process.env.NODE_ENV) === "test") {
    if (!memoryStore) memoryStore = createMemoryAccountDeletionStore();
    return memoryStore;
  }
  throw new AccountDeletionStoreError(
    "ACCOUNT_DELETE_UNAVAILABLE",
    "Account deletion is not configured",
    503,
  );
}

export function createMemoryAccountDeletionStore(): AccountDeletionStore {
  return {
    async anonymizeMatchHistory(userId) {
      for (const row of memoryState.matchPlayers) {
        if (row.userId === userId) {
          row.userId = null;
          row.displayName = DELETED_PLAYER_DISPLAY_NAME;
        }
      }
      for (const [matchId, winner] of memoryState.matchWinners) {
        if (winner === userId) memoryState.matchWinners.set(matchId, null);
      }
    },
    async deleteOwnedRows(userId) {
      memoryState.reports = memoryState.reports.filter((row) => row.reporterId !== userId);
      memoryState.blocks = memoryState.blocks.filter(
        (row) => row.blockerId !== userId && row.blockedUserId !== userId,
      );
      memoryState.friendships = memoryState.friendships.filter(
        (row) => row.requesterId !== userId && row.addresseeId !== userId,
      );
      memoryState.stats.delete(userId);
      memoryState.bans.delete(userId);
      memoryState.profiles.delete(userId);
    },
    async deleteAuthUser(userId) {
      memoryState.authUsers.delete(userId);
    },
  };
}

export function createSupabaseAccountDeletionStore(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): AccountDeletionStore {
  return {
    async anonymizeMatchHistory(userId) {
      await supabaseRpc(env, fetchImpl, "delete_account_owned_data", { p_user_id: userId });
    },
    async deleteOwnedRows(_userId) {
      // delete_account_owned_data anonymizes history and removes owned rows
      // in one service-role RPC so a partial wipe cannot leave a live profile.
    },
    async deleteAuthUser(userId) {
      await deleteSupabaseAuthUser(env, fetchImpl, userId);
    },
  };
}

async function supabaseRpc(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  fn: string,
  body: Record<string, unknown>,
): Promise<void> {
  const { baseUrl, serviceRoleKey } = requireServiceRole(env);
  const response = await fetchImpl(`${baseUrl}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: serviceRoleHeaders(serviceRoleKey, true),
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new AccountDeletionStoreError(
      "ACCOUNT_DELETE_FAILED",
      "Could not delete account data",
      503,
    );
  }
}

async function deleteSupabaseAuthUser(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  userId: string,
): Promise<void> {
  const { baseUrl, serviceRoleKey } = requireServiceRole(env);
  // Equivalent to supabase.auth.admin.deleteUser(userId) on the Auth admin API.
  const response = await fetchImpl(
    `${baseUrl}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
    {
      method: "DELETE",
      headers: serviceRoleHeaders(serviceRoleKey, false),
    },
  );
  if (!response.ok && response.status !== 404) {
    throw new AccountDeletionStoreError(
      "ACCOUNT_DELETE_FAILED",
      "Could not delete the sign-in account",
      503,
    );
  }
}

function requireServiceRole(env: NodeJS.ProcessEnv): { baseUrl: string; serviceRoleKey: string } {
  const baseUrl = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceRoleKey) {
    throw new AccountDeletionStoreError(
      "ACCOUNT_DELETE_UNAVAILABLE",
      "Account deletion is not configured",
      503,
    );
  }
  return { baseUrl, serviceRoleKey };
}

function serviceRoleHeaders(serviceRoleKey: string, json: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    Accept: "application/json",
  };
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}
