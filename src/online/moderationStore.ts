import { isUserId } from "./displayNameAdmin";

export const REPORT_REASONS = ["offensive_name", "cheating", "harassment", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_NOTE_MAX_LENGTH = 500;

export interface StoredReport {
  reporterId: string;
  reportedUserId: string;
  matchId: string | null;
  reason: ReportReason;
  note: string | null;
  createdAt: string;
}

export interface InsertReportInput {
  reporterId: string;
  reportedUserId: string;
  matchId: string | null;
  reason: ReportReason;
  note: string | null;
  createdAt?: string;
}

export interface ModerationStore {
  insertReport(input: InsertReportInput): Promise<StoredReport>;
  listReportsForUserSince(reportedUserId: string, sinceIso: string): Promise<StoredReport[]>;
  listBlockedUserIds(userId: string): Promise<string[]>;
  listBlockRelations(userId: string): Promise<Array<{ blockerId: string; blockedUserId: string }>>;
  upsertBlock(blockerId: string, blockedUserId: string): Promise<void>;
  deleteBlock(blockerId: string, blockedUserId: string): Promise<void>;
}

export interface ModerationStoreDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  store?: ModerationStore;
}

export class ModerationStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ModerationStoreError";
    this.code = code;
    this.status = status;
  }
}

const memoryReports: StoredReport[] = [];
const memoryBlocks = new Map<string, Set<string>>();

let storeOverride: ModerationStore | null = null;
let memoryStore: ModerationStore | null = null;

export function isReportReason(value: unknown): value is ReportReason {
  return typeof value === "string" && (REPORT_REASONS as readonly string[]).includes(value);
}

export function normalizeReportNote(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new ModerationStoreError("INVALID_NOTE", "note must be a string", 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, REPORT_NOTE_MAX_LENGTH);
}

export function createMemoryModerationStore(): ModerationStore {
  return {
    async insertReport(input) {
      const row: StoredReport = {
        reporterId: input.reporterId,
        reportedUserId: input.reportedUserId,
        matchId: input.matchId,
        reason: input.reason,
        note: input.note,
        createdAt: input.createdAt ?? new Date().toISOString(),
      };
      memoryReports.push(row);
      return row;
    },
    async listReportsForUserSince(reportedUserId, sinceIso) {
      return memoryReports.filter(
        (row) => row.reportedUserId === reportedUserId && row.createdAt >= sinceIso,
      );
    },
    async listBlockedUserIds(userId) {
      return [...(memoryBlocks.get(userId) ?? [])];
    },
    async listBlockRelations(userId) {
      const relations: Array<{ blockerId: string; blockedUserId: string }> = [];
      for (const [blockerId, blocked] of memoryBlocks) {
        for (const blockedUserId of blocked) {
          if (blockerId === userId || blockedUserId === userId) {
            relations.push({ blockerId, blockedUserId });
          }
        }
      }
      return relations;
    },
    async upsertBlock(blockerId, blockedUserId) {
      const set = memoryBlocks.get(blockerId) ?? new Set<string>();
      set.add(blockedUserId);
      memoryBlocks.set(blockerId, set);
    },
    async deleteBlock(blockerId, blockedUserId) {
      const set = memoryBlocks.get(blockerId);
      if (!set) return;
      set.delete(blockedUserId);
      if (set.size === 0) memoryBlocks.delete(blockerId);
    },
  };
}

export function resetModerationStoreForTests(): void {
  memoryReports.length = 0;
  memoryBlocks.clear();
  storeOverride = null;
  memoryStore = null;
}

export function setModerationStoreForTests(store: ModerationStore | null): void {
  storeOverride = store;
}

export function hasSupabaseModerationConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

export function resolveModerationStore(deps: ModerationStoreDeps = {}): ModerationStore {
  if (deps.store) return deps.store;
  if (storeOverride) return storeOverride;
  const env = deps.env ?? process.env;
  if (hasSupabaseModerationConfig(env)) {
    return createSupabaseModerationStore(env, deps.fetchImpl ?? fetch);
  }
  if (!memoryStore) memoryStore = createMemoryModerationStore();
  return memoryStore;
}

export function createSupabaseModerationStore(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): ModerationStore {
  return {
    async insertReport(input) {
      const rows = await supabaseRest<Array<Record<string, unknown>>>(env, fetchImpl, "reports", {
        method: "POST",
        prefer: "return=representation",
        body: {
          reporter_id: input.reporterId,
          reported_user_id: input.reportedUserId,
          match_id: input.matchId,
          reason: input.reason,
          note: input.note,
        },
      });
      const row = rows[0] ?? {};
      return {
        reporterId: readString(row.reporter_id) ?? input.reporterId,
        reportedUserId: readString(row.reported_user_id) ?? input.reportedUserId,
        matchId: readString(row.match_id) ?? input.matchId,
        reason: isReportReason(row.reason) ? row.reason : input.reason,
        note: readString(row.note) ?? input.note,
        createdAt: readString(row.created_at) ?? new Date().toISOString(),
      };
    },
    async listReportsForUserSince(reportedUserId, sinceIso) {
      const rows = await supabaseRest<Array<Record<string, unknown>>>(
        env,
        fetchImpl,
        `reports?select=reporter_id,reported_user_id,match_id,reason,note,created_at&reported_user_id=eq.${encodeURIComponent(reportedUserId)}&created_at=gte.${encodeURIComponent(sinceIso)}`,
      );
      return rows.map((row) => ({
        reporterId: readString(row.reporter_id) ?? "",
        reportedUserId: readString(row.reported_user_id) ?? reportedUserId,
        matchId: readString(row.match_id),
        reason: isReportReason(row.reason) ? row.reason : "other",
        note: readString(row.note),
        createdAt: readString(row.created_at) ?? sinceIso,
      })).filter((row) => row.reporterId);
    },
    async listBlockedUserIds(userId) {
      const rows = await supabaseRest<Array<{ blocked_user_id?: unknown }>>(
        env,
        fetchImpl,
        `blocks?select=blocked_user_id&blocker_id=eq.${encodeURIComponent(userId)}`,
      );
      return rows
        .map((row) => readString(row.blocked_user_id))
        .filter((id): id is string => Boolean(id));
    },
    async listBlockRelations(userId) {
      const encoded = encodeURIComponent(userId);
      const rows = await supabaseRest<Array<{ blocker_id?: unknown; blocked_user_id?: unknown }>>(
        env,
        fetchImpl,
        `blocks?select=blocker_id,blocked_user_id&or=(blocker_id.eq.${encoded},blocked_user_id.eq.${encoded})`,
      );
      return rows
        .map((row) => ({
          blockerId: readString(row.blocker_id) ?? "",
          blockedUserId: readString(row.blocked_user_id) ?? "",
        }))
        .filter((row) => row.blockerId && row.blockedUserId);
    },
    async upsertBlock(blockerId, blockedUserId) {
      await supabaseRest(env, fetchImpl, "blocks", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=minimal",
        body: {
          blocker_id: blockerId,
          blocked_user_id: blockedUserId,
        },
      });
    },
    async deleteBlock(blockerId, blockedUserId) {
      await supabaseRest(
        env,
        fetchImpl,
        `blocks?blocker_id=eq.${encodeURIComponent(blockerId)}&blocked_user_id=eq.${encodeURIComponent(blockedUserId)}`,
        { method: "DELETE", prefer: "return=minimal" },
      );
    },
  };
}

export function requireUserUuid(value: unknown, code: string, message: string): string {
  if (!isUserId(value)) {
    throw new ModerationStoreError(code, message, 400);
  }
  return value.trim();
}

async function supabaseRest<T>(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  pathAndQuery: string,
  options: {
    method?: string;
    prefer?: string;
    body?: unknown;
  } = {},
): Promise<T> {
  const baseUrl = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceRoleKey) {
    throw new ModerationStoreError(
      "MODERATION_UNAVAILABLE",
      "Moderation storage is not configured",
      503,
    );
  }

  const headers: Record<string, string> = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    Accept: "application/json",
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.prefer) headers.Prefer = options.prefer;

  const response = await fetchImpl(`${baseUrl}/rest/v1/${pathAndQuery}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  if (!response.ok) {
    throw new ModerationStoreError(
      "MODERATION_UNAVAILABLE",
      "Moderation storage is temporarily unavailable",
      503,
    );
  }
  if (response.status === 204) return [] as T;
  const text = await response.text();
  if (!text) return [] as T;
  return JSON.parse(text) as T;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
