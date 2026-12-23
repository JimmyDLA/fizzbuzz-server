/**
 * Strip auth secrets from values before they reach stdout.
 * Join logs used to print Colyseus options, which include `accessToken`.
 */

export const REDACTED_LOG_VALUE = "[redacted]";

const SENSITIVE_KEY_PATTERN =
  /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|authorization|auth|password|passwd|secret|client[_-]?secret|jwt|cookie|api[_-]?key)$/i;

const SENSITIVE_KEY_FRAGMENT =
  /token|password|passwd|secret|authorization|jwt|cookie/i;

const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BEARER_PATTERN = /^Bearer\s+\S+/i;

export function isSensitiveLogKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  return SENSITIVE_KEY_PATTERN.test(trimmed) || SENSITIVE_KEY_FRAGMENT.test(trimmed);
}

function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (JWT_PATTERN.test(trimmed)) return true;
  if (BEARER_PATTERN.test(trimmed)) return true;
  return false;
}

/**
 * Return a copy of `value` with sensitive keys and token-shaped strings replaced.
 * The original object is left unchanged.
 */
export function redactSensitiveForLog(value: unknown): unknown {
  return redactValue(value, new WeakSet<object>());
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return looksLikeSecretValue(value) ? REDACTED_LOG_VALUE : value;
  }
  if (value == null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    output[key] = isSensitiveLogKey(key) ? REDACTED_LOG_VALUE : redactValue(nested, seen);
  }
  return output;
}
