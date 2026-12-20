interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Per-key token bucket. Capacity is the allowed burst; refill is the sustained rate.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  tryRemove(key: string, now = this.now()): { allowed: boolean; tokens: number; rate: number } {
    const bucket = this.refill(key, now);
    if (bucket.tokens < 1) {
      this.buckets.set(key, bucket);
      return { allowed: false, tokens: bucket.tokens, rate: this.refillPerSec };
    }
    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return { allowed: true, tokens: bucket.tokens, rate: this.refillPerSec };
  }

  forget(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  prune(now = this.now(), staleMs = 60_000): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt >= staleMs) this.buckets.delete(key);
    }
  }

  size(): number {
    return this.buckets.size;
  }

  private refill(key: string, now: number): Bucket {
    const existing = this.buckets.get(key);
    if (!existing) {
      return { tokens: this.capacity, updatedAt: now };
    }
    const elapsedSec = Math.max(0, now - existing.updatedAt) / 1000;
    const tokens = Math.min(this.capacity, existing.tokens + elapsedSec * this.refillPerSec);
    return { tokens, updatedAt: now };
  }
}
