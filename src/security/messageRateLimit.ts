import { CloseCode, type Client } from "@colyseus/core";
import { TokenBucketLimiter } from "./tokenBucket";
import {
  RATE_LIMIT_CLOSE_REASON,
  RATE_LIMIT_EVENT,
  RATE_LIMIT_MESSAGE,
  readSecurityConfig,
} from "./securityConfig";

export type RateLimitedClient = Client & {
  auth?: { userId?: string };
};

/**
 * Per-connection token bucket for room messages.
 * A flood is logged and the client is disconnected with a consented close so
 * the seat is released instead of sitting in reconnect grace.
 */
export class ConnectionMessageRateLimiter {
  private readonly buckets: TokenBucketLimiter;
  private readonly disconnected = new Set<string>();

  constructor(
    capacity = readSecurityConfig().messageRateCapacity,
    refillPerSec = readSecurityConfig().messageRateRefillPerSec,
    now: () => number = () => Date.now(),
  ) {
    this.buckets = new TokenBucketLimiter(capacity, refillPerSec, now);
  }

  allow(client: RateLimitedClient, messageType: string): boolean {
    const sessionId = client.sessionId;
    if (this.disconnected.has(sessionId)) return false;

    const result = this.buckets.tryRemove(sessionId);
    if (result.allowed) return true;

    this.disconnected.add(sessionId);
    const userId = typeof client.auth?.userId === "string" ? client.auth.userId : undefined;
    console.warn("[RateLimit] disconnecting flooding client", {
      sessionId,
      userId,
      messageType,
      remainingTokens: result.tokens,
      refillPerSec: result.rate,
    });
    try {
      client.send(RATE_LIMIT_EVENT, {
        reason: RATE_LIMIT_CLOSE_REASON,
        message: RATE_LIMIT_MESSAGE,
      });
    } catch {
      // Socket may already be gone.
    }
    try {
      client.leave?.(CloseCode.CONSENTED, RATE_LIMIT_CLOSE_REASON);
    } catch {
      // Ignore disconnect errors.
    }
    return false;
  }

  forget(sessionId: string): void {
    this.buckets.forget(sessionId);
    this.disconnected.delete(sessionId);
  }

  clear(): void {
    this.buckets.clear();
    this.disconnected.clear();
  }
}

type MessageCallback = (client: Client, message: any) => void;
type CatchAllCallback = (client: Client, type: string | number, message: any) => void;

/**
 * Wrap Colyseus `onMessage` so every registered handler shares one bucket.
 */
export function wrapOnMessageWithRateLimit(
  register: {
    onMessage: (...args: any[]) => any;
  },
  limiter: Pick<ConnectionMessageRateLimiter, "allow">,
): void {
  const original = register.onMessage.bind(register);
  register.onMessage = ((messageType: string | number, validationSchemaOrCallback: any, maybeCallback?: any) => {
    if (typeof maybeCallback === "function") {
      const wrapped = wrapCallback(String(messageType), maybeCallback, limiter);
      return original(messageType, validationSchemaOrCallback, wrapped);
    }
    if (typeof validationSchemaOrCallback === "function") {
      const wrapped = wrapCallback(String(messageType), validationSchemaOrCallback, limiter);
      return original(messageType, wrapped);
    }
    return original(messageType, validationSchemaOrCallback, maybeCallback);
  }) as typeof register.onMessage;
}

function wrapCallback(
  messageType: string,
  callback: MessageCallback | CatchAllCallback,
  limiter: Pick<ConnectionMessageRateLimiter, "allow">,
): MessageCallback | CatchAllCallback {
  if (messageType === "*") {
    return (client: Client, type: string | number, message: any) => {
      if (!limiter.allow(client, String(type))) return;
      (callback as CatchAllCallback)(client, type, message);
    };
  }
  return (client: Client, message: any) => {
    if (!limiter.allow(client, messageType)) return;
    (callback as MessageCallback)(client, message);
  };
}
