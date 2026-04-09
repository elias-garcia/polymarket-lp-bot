/**
 * Simple token bucket rate limiter.
 *
 * Refills tokens at a fixed rate. Each request consumes one token.
 * If no tokens are available, the request is rejected.
 *
 * Usage:
 *   const limiter = createRateLimiter({ maxTokens: 100, refillRate: 100, refillIntervalMs: 60_000 });
 *   if (limiter.canConsume()) {
 *     limiter.consume();
 *     await callApi();
 *   }
 */

export type RateLimiterConfig = Readonly<{
  /** Maximum tokens in the bucket */
  maxTokens: number;
  /** Tokens to add per refill interval */
  refillRate: number;
  /** Refill interval in milliseconds */
  refillIntervalMs: number;
}>;

export type RateLimiter = {
  /** Check if a token is available (does not consume) */
  canConsume(): boolean;
  /** Consume one token. Returns false if none available. */
  consume(): boolean;
  /** Current number of available tokens */
  tokensAvailable(): number;
};

export function createRateLimiter(config: RateLimiterConfig): RateLimiter {
  let tokens = config.maxTokens;
  let lastRefill = Date.now();

  function refill(): void {
    const now = Date.now();
    const elapsed = now - lastRefill;
    const intervals = Math.floor(elapsed / config.refillIntervalMs);
    if (intervals > 0) {
      tokens = Math.min(config.maxTokens, tokens + intervals * config.refillRate);
      lastRefill += intervals * config.refillIntervalMs;
    }
  }

  return {
    canConsume(): boolean {
      refill();
      return tokens > 0;
    },

    consume(): boolean {
      refill();
      if (tokens <= 0) {
        return false;
      }
      tokens--;
      return true;
    },

    tokensAvailable(): number {
      refill();
      return tokens;
    },
  };
}
