import { readSecurityConfig } from "./securityConfig";

export interface IpSource {
  ip?: string | string[];
  headers?: HeaderReader;
  req?: { headers?: HeaderReader; socket?: { remoteAddress?: string } };
  request?: { headers?: HeaderReader; socket?: { remoteAddress?: string } };
}

type HeaderReader =
  | Headers
  | {
      get?(name: string): string | null;
      [key: string]: unknown;
    };

/**
 * Resolve the client IP for join throttling.
 * Proxy headers are used only when TRUST_PROXY is on, so a client cannot
 * spoof X-Forwarded-For on a direct connection.
 */
export function readClientIp(
  source: IpSource | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!source) return undefined;
  const trustProxy = readSecurityConfig(env).trustProxy;
  if (trustProxy) {
    const forwarded = readHeader(source.headers, "x-forwarded-for")
      ?? readHeader(source.req?.headers, "x-forwarded-for")
      ?? readHeader(source.request?.headers, "x-forwarded-for");
    const firstHop = forwarded?.split(",")[0]?.trim();
    if (firstHop) return normalizeIp(firstHop);

    const realIp = readHeader(source.headers, "x-real-ip")
      ?? readHeader(source.req?.headers, "x-real-ip")
      ?? readHeader(source.request?.headers, "x-real-ip");
    if (realIp) return normalizeIp(realIp);
  }

  const direct = firstIp(source.ip)
    ?? source.req?.socket?.remoteAddress
    ?? source.request?.socket?.remoteAddress;
  return direct ? normalizeIp(direct) : undefined;
}

function firstIp(ip: string | string[] | undefined): string | undefined {
  if (Array.isArray(ip)) return ip.find((entry) => typeof entry === "string" && entry.trim())?.trim();
  if (typeof ip === "string" && ip.trim()) return ip.trim();
  return undefined;
}

function readHeader(headers: HeaderReader | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    const value = headers.get(name) ?? headers.get(name.toLowerCase());
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }
  const record = headers as Record<string, unknown>;
  const value = record[name] ?? record[name.toLowerCase()];
  if (Array.isArray(value)) {
    const first = value.find((entry) => typeof entry === "string" && entry.trim());
    return typeof first === "string" ? first.trim() : undefined;
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/, "").trim();
}
