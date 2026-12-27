/**
 * In-memory sliding window of event timestamps.
 * Empty keys are deleted so idle players cannot leak memory.
 */
export class SlidingWindowCounter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Record a hit when the key is still under the cap. */
  tryHit(key: string, now = this.now()): boolean {
    const recent = this.pruneKey(key, now);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  count(key: string, now = this.now()): number {
    return this.pruneKey(key, now).length;
  }

  forget(key: string): void {
    this.hits.delete(key);
  }

  clear(): void {
    this.hits.clear();
  }

  /** Drop every key whose newest hit is outside the window. */
  prune(now = this.now()): void {
    for (const key of [...this.hits.keys()]) {
      this.pruneKey(key, now);
    }
  }

  size(): number {
    return this.hits.size;
  }

  private pruneKey(key: string, now: number): number[] {
    const previous = this.hits.get(key) ?? [];
    const recent = previous.filter((at) => now - at < this.windowMs);
    if (recent.length === 0) {
      this.hits.delete(key);
      return [];
    }
    this.hits.set(key, recent);
    return recent;
  }
}
