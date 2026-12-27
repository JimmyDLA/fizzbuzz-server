import { SlidingWindowCounter } from "./slidingWindow";
import { TAP_WINDOW_MS, readMaxTapsPerSecond } from "./securityConfig";

/**
 * Per-player tap cap shared by Tapping Race and the other tap games.
 * 25 taps/sec leaves room for fast multi-finger play and still stops scripts.
 */
export class TapRateLimiter {
  private window: SlidingWindowCounter;

  constructor(
    maxPerSecond = readMaxTapsPerSecond(),
    windowMs = TAP_WINDOW_MS,
    now: () => number = () => Date.now(),
  ) {
    this.window = new SlidingWindowCounter(windowMs, maxPerSecond, now);
  }

  allow(playerId: string, now?: number): boolean {
    return this.window.tryHit(playerId, now);
  }

  forget(playerId: string): void {
    this.window.forget(playerId);
  }

  reset(): void {
    this.window.clear();
  }
}
