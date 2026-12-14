import { sleep } from "./timeout";

/**
 * Classic token bucket: holds up to `capacity` tokens and refills continuously at
 * `refillPerSecond`. A request for n tokens waits until n are available.
 *
 * Why a bucket rather than "N requests per fixed minute window": a bucket allows short
 * bursts (good for latency) while still enforcing the long-run average, and it has
 * no "thundering herd" at the start of each window.
 *
 * This is per-process. With several worker processes you would move the bucket into
 * Redis (a Lua script doing the same arithmetic atomically) — see docs/ARCHITECTURE.md.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    readonly capacity: number,
    readonly refillPerSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  private refill() {
    const t = this.now();
    const elapsed = (t - this.last) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
    this.last = t;
  }

  /** Take n tokens if available right now. */
  tryTake(n = 1): boolean {
    this.refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }

  /** How long (ms) until n tokens would be available. */
  waitTimeMs(n = 1): number {
    this.refill();
    const need = Math.min(n, this.capacity) - this.tokens;
    return need <= 0 ? 0 : Math.ceil((need / this.refillPerSecond) * 1000);
  }

  /**
   * Wait until n tokens are available, then take them. Requests larger than the
   * capacity are clamped so one huge LLM call can't deadlock forever.
   */
  async take(n = 1, signal?: AbortSignal): Promise<void> {
    const amount = Math.min(n, this.capacity);
    while (!this.tryTake(amount)) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      await sleep(Math.max(10, this.waitTimeMs(amount)));
    }
  }

  available(): number {
    this.refill();
    return this.tokens;
  }
}

/** One bucket per key (e.g. per GitHub installation id). */
export class KeyedRateLimiter {
  private buckets = new Map<string, TokenBucket>();
  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {}
  bucket(key: string): TokenBucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = new TokenBucket(this.capacity, this.refillPerSecond);
      this.buckets.set(key, b);
    }
    return b;
  }
}
