/**
 * Server-authoritative display name rules for online onboarding and renames.
 *
 * Allowed characters: Unicode letters and numbers, spaces, and the simple
 * punctuation `. _ - ' !`. The documented pattern is:
 *   /^[\p{L}\p{N} ._'\-!]+$/u
 *
 * Guest names (`Guest-XXXX`) are not generated; every player picks a real name.
 */

export const DISPLAY_NAME_MIN_LENGTH = 3;
export const DISPLAY_NAME_MAX_LENGTH = 16;
export const DISPLAY_NAME_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** Letters, numbers, spaces, and `. _ - ' !`. */
export const DISPLAY_NAME_ALLOWED_PATTERN = /^[\p{L}\p{N} ._'\-!]+$/u;

export const DISPLAY_NAME_TAKEN_IN_ROOM_MESSAGE = "That name is already taken in this room";

export type DisplayNameErrorCode =
  | "too_short"
  | "too_long"
  | "invalid_chars"
  | "not_allowed"
  | "taken_in_room";

export type DisplayNameModerationDecision = {
  allowed: boolean;
  reason?: string;
};

/**
 * Pluggable content-moderation hook. ON-15 can register a profanity filter
 * with `setDisplayNameModerationHook` without changing call sites.
 */
export type DisplayNameModerationHook = (
  name: string,
) => DisplayNameModerationDecision | Promise<DisplayNameModerationDecision>;

export type ValidateDisplayNameOptions = {
  existingRoomNames?: readonly string[];
  moderationHook?: DisplayNameModerationHook;
};

export type DisplayNameValidationSuccess = {
  valid: true;
  normalizedName: string;
};

export type DisplayNameValidationFailure = {
  valid: false;
  code: DisplayNameErrorCode;
  message: string;
  normalizedName?: string;
};

export type DisplayNameValidationResult =
  | DisplayNameValidationSuccess
  | DisplayNameValidationFailure;

export type DisplayNameCooldownResult = {
  allowed: boolean;
  nextAllowedAt: string | null;
  remainingMs: number;
  reason?: string;
};

const DISPLAY_NAME_MESSAGES: Record<DisplayNameErrorCode, string> = {
  too_short: "Display name must be at least 3 characters",
  too_long: "Display name must be at most 16 characters",
  invalid_chars: "Display name can only use letters, numbers, spaces, and . _ - ' !",
  not_allowed: "That display name is not allowed",
  taken_in_room: DISPLAY_NAME_TAKEN_IN_ROOM_MESSAGE,
};

const allowAllDisplayNames: DisplayNameModerationHook = () => ({ allowed: true });

let defaultModerationHook: DisplayNameModerationHook = allowAllDisplayNames;

export function setDisplayNameModerationHook(hook: DisplayNameModerationHook | null): void {
  defaultModerationHook = hook ?? allowAllDisplayNames;
}

export function getDisplayNameModerationHook(): DisplayNameModerationHook {
  return defaultModerationHook;
}

/**
 * Trim edges and collapse internal whitespace runs to a single space.
 * Leading/trailing whitespace is removed rather than rejected.
 */
export function normalizeDisplayName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function fail(
  code: DisplayNameErrorCode,
  extras?: { message?: string; normalizedName?: string },
): DisplayNameValidationFailure {
  return {
    valid: false,
    code,
    message: extras?.message ?? DISPLAY_NAME_MESSAGES[code],
    ...(extras?.normalizedName !== undefined ? { normalizedName: extras.normalizedName } : {}),
  };
}

function isTakenInRoom(normalizedName: string, existingRoomNames: readonly string[]): boolean {
  const needle = normalizedName.toLowerCase();
  return existingRoomNames.some((existing) => normalizeDisplayName(existing).toLowerCase() === needle);
}

export async function validateDisplayName(
  name: unknown,
  options: ValidateDisplayNameOptions = {},
): Promise<DisplayNameValidationResult> {
  if (typeof name !== "string") {
    return fail("too_short");
  }

  const normalizedName = normalizeDisplayName(name);
  const length = [...normalizedName].length;

  if (length < DISPLAY_NAME_MIN_LENGTH) {
    return fail("too_short", { normalizedName });
  }
  if (length > DISPLAY_NAME_MAX_LENGTH) {
    return fail("too_long", { normalizedName });
  }
  if (!DISPLAY_NAME_ALLOWED_PATTERN.test(normalizedName)) {
    return fail("invalid_chars", { normalizedName });
  }

  const hook = options.moderationHook ?? defaultModerationHook;
  let decision: DisplayNameModerationDecision;
  try {
    decision = await hook(normalizedName);
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : DISPLAY_NAME_MESSAGES.not_allowed;
    return fail("not_allowed", { message: reason, normalizedName });
  }
  if (!decision.allowed) {
    return fail("not_allowed", {
      message: decision.reason?.trim() || DISPLAY_NAME_MESSAGES.not_allowed,
      normalizedName,
    });
  }

  if (options.existingRoomNames && isTakenInRoom(normalizedName, options.existingRoomNames)) {
    return fail("taken_in_room", { normalizedName });
  }

  return { valid: true, normalizedName };
}

function toEpochMs(value: string | Date | number): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 7-day rename cooldown. First-time onboarding is always allowed:
 * `displayNameConfirmed === false` or a null/missing `displayNameUpdatedAt`.
 */
export function checkDisplayNameCooldown(
  displayNameUpdatedAt: string | Date | number | null | undefined,
  now: string | Date | number = Date.now(),
  displayNameConfirmed?: boolean,
): DisplayNameCooldownResult {
  if (displayNameConfirmed === false || displayNameUpdatedAt == null || displayNameUpdatedAt === "") {
    return { allowed: true, nextAllowedAt: null, remainingMs: 0 };
  }

  const updatedAtMs = toEpochMs(displayNameUpdatedAt);
  const nowMs = toEpochMs(now) ?? Date.now();
  if (updatedAtMs == null) {
    return { allowed: true, nextAllowedAt: null, remainingMs: 0 };
  }

  const nextAllowedMs = updatedAtMs + DISPLAY_NAME_COOLDOWN_MS;
  const remainingMs = Math.max(0, nextAllowedMs - nowMs);
  if (remainingMs === 0) {
    return { allowed: true, nextAllowedAt: null, remainingMs: 0 };
  }

  const nextAllowedAt = new Date(nextAllowedMs).toISOString();
  return {
    allowed: false,
    nextAllowedAt,
    remainingMs,
    reason: `You can change your display name again after ${nextAllowedAt}`,
  };
}
