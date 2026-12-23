import { timingSafeEqual } from "node:crypto";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const DISPLAY_NAME_RESET_FALLBACK_PREFIX = "Player-";

export interface DisplayNameResetResult {
  userId: string;
  displayName: string;
  displayNameConfirmed: false;
  displayNameUpdatedAt: null;
}

export interface DisplayNameAdminDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  updateProfile?: (
    userId: string,
    patch: {
      displayName: string;
      displayNameConfirmed: false;
      displayNameUpdatedAt: null;
    },
  ) => Promise<DisplayNameResetResult>;
}

export class DisplayNameAdminError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "DisplayNameAdminError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Stable fallback shown after a moderator reset. Uses a short slice of the
 * user id so the name stays within the confirmed 16-character limit.
 */
export function formatFallbackDisplayName(userId: string): string {
  const compact = userId.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const shortId = (compact.slice(0, 8) || "player").slice(0, 8);
  return `${DISPLAY_NAME_RESET_FALLBACK_PREFIX}${shortId}`;
}

export function isUserId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value.trim());
}

export function readAdminApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = env.ADMIN_API_KEY?.trim();
  return key ? key : undefined;
}

export function adminApiKeyMatches(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token ? token : undefined;
}

/**
 * Moderator force-reset: replace the saved name with `Player-<shortId>`,
 * clear confirmation, and wipe the rename cooldown so the player can pick a
 * fresh name on the next visit.
 */
export async function forceResetDisplayName(
  userId: string,
  deps: DisplayNameAdminDeps = {},
): Promise<DisplayNameResetResult> {
  const trimmed = userId.trim();
  if (!isUserId(trimmed)) {
    throw new DisplayNameAdminError("INVALID_USER_ID", "A valid user id is required", 400);
  }

  const displayName = formatFallbackDisplayName(trimmed);
  const patch = {
    displayName,
    displayNameConfirmed: false as const,
    displayNameUpdatedAt: null,
  };

  if (deps.updateProfile) {
    return deps.updateProfile(trimmed, patch);
  }

  return patchProfileDisplayName(trimmed, patch, deps);
}

async function patchProfileDisplayName(
  userId: string,
  patch: {
    displayName: string;
    displayNameConfirmed: false;
    displayNameUpdatedAt: null;
  },
  deps: DisplayNameAdminDeps,
): Promise<DisplayNameResetResult> {
  const env = deps.env ?? process.env;
  const baseUrl = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceRoleKey) {
    throw new DisplayNameAdminError(
      "ADMIN_NOT_CONFIGURED",
      "Display name reset is not configured",
      503,
    );
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `${baseUrl}/rest/v1/profiles?user_id=eq.${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        display_name: patch.displayName,
        display_name_confirmed: false,
        display_name_updated_at: null,
      }),
    },
  );

  if (!response.ok) {
    throw new DisplayNameAdminError(
      "RESET_FAILED",
      "Could not reset that display name",
      502,
    );
  }

  const rows = (await response.json()) as Array<{
    user_id?: unknown;
    display_name?: unknown;
    display_name_confirmed?: unknown;
    display_name_updated_at?: unknown;
  }>;
  const row = rows[0];
  if (!row || typeof row.user_id !== "string") {
    throw new DisplayNameAdminError("PROFILE_NOT_FOUND", "Profile not found", 404);
  }

  return {
    userId: row.user_id,
    displayName: typeof row.display_name === "string" ? row.display_name : patch.displayName,
    displayNameConfirmed: false,
    displayNameUpdatedAt: null,
  };
}
