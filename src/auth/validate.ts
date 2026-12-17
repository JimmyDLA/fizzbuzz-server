const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_EMAIL_LENGTH = 254;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;

/** `trim().toLowerCase()`. Returns null when the value is not a usable string. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function isValidEmail(email: string): boolean {
  return email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email);
}

export type PasswordIssue = "short" | "long" | "ok";

export function passwordIssue(password: unknown): PasswordIssue {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) return "short";
  if (password.length > MAX_PASSWORD_LENGTH) return "long";
  return "ok";
}

/** Accepts a string or Apple's `{ givenName, familyName }` object. */
export function readPersonName(value: unknown): string | null {
  if (typeof value === "string") return cleanName(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { givenName?: unknown; familyName?: unknown };
  const parts = [record.givenName, record.familyName]
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return cleanName(parts.join(" "));
}

function cleanName(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return null;
  if (/[\r\n]/.test(trimmed)) return null;
  return trimmed;
}
