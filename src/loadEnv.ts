import { readFileSync } from "node:fs";
import path from "node:path";

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Load `.env` into `process.env` without replacing variables that are already set.
 * A missing file is ignored. Tests do not call this, so `npm test` stays isolated
 * from a local `.env`.
 */
export function loadEnv(options: { path?: string; env?: NodeJS.ProcessEnv } = {}): void {
  const filePath = options.path ?? path.resolve(process.cwd(), ".env");
  const env = options.env ?? process.env;
  let contents: string;
  try {
    contents = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const [key, value] of parseEnv(contents)) {
    if (env[key] === undefined) env[key] = value;
  }
}

export function parseEnv(contents: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  const lines = contents.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const separator = withoutExport.indexOf("=");
    if (separator <= 0) continue;
    const key = withoutExport.slice(0, separator).trim();
    if (!KEY_PATTERN.test(key)) continue;
    entries.push([key, parseValue(withoutExport.slice(separator + 1))]);
  }
  return entries;
}

function parseValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"")) return readQuoted(trimmed, "\"", true);
  if (trimmed.startsWith("'")) return readQuoted(trimmed, "'", false);
  const comment = trimmed.search(/\s#/);
  return comment === -1 ? trimmed : trimmed.slice(0, comment).trimEnd();
}

function readQuoted(value: string, quote: "\"" | "'", unescape: boolean): string {
  let result = "";
  for (let index = 1; index < value.length; index += 1) {
    const char = value[index];
    if (char === quote) return result;
    if (unescape && char === "\\" && index + 1 < value.length) {
      const next = value[index + 1];
      index += 1;
      if (next === "n") result += "\n";
      else if (next === "r") result += "\r";
      else if (next === "t") result += "\t";
      else result += next;
      continue;
    }
    result += char;
  }
  return result;
}
