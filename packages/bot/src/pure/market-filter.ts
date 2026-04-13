/**
 * Market filter predicates — pure functions used by the HTTP rewards adapter
 * during both Phase-2 (pre-CLOB cheap filters) and Phase-3 (post-CLOB buildConfig).
 *
 * Each function is a single decision with no side effects: it reads its inputs
 * and returns a boolean (or a discriminated union for richer skip details).
 * All logging stays in the caller (http-rewards adapter).
 *
 * Keeping the predicates here means:
 *   • They can be unit-tested independently of HTTP transport.
 *   • Phase-2 and Phase-3 checks use identical arithmetic — no unit-mismatch bugs.
 *   • New checks are added in one place and are immediately testable.
 */

// ── Phase-2 pre-CLOB predicates ──────────────────────────────────────────────
// These only require rewards-API data and run before any CLOB call.

/**
 * Returns true when `rewardsMinSize` is defined.
 * A market without a minimum LP order size is not properly configured for rewards.
 */
export function hasRewardsMinSize(rewardsMinSize: number | undefined): boolean {
  return rewardsMinSize !== undefined;
}

/**
 * Returns true when `volume24h` is defined.
 * Without 24 h volume the fill-risk formula cannot be evaluated; unknown volume
 * could hide dangerous activity so it must not be treated as zero.
 */
export function hasVolumeData(volume24h: number | undefined): boolean {
  return volume24h !== undefined;
}

/**
 * Returns true when the market's competitiveness meets or exceeds `min`.
 * When `min` is undefined no floor is enforced.
 *
 * `competitiveness` is the raw decimal from the rewards API (e.g. 0.37).
 */
export function isCompetitivenessAcceptable(
  competitiveness: number,
  min: number | undefined,
): boolean {
  if (min === undefined) return true;
  return competitiveness >= min;
}

/**
 * Returns true when the market's max incentive spread meets or exceeds `minDecimal`.
 *
 * **Unit handling (important):** the rewards API returns `rewards_max_spread` in
 * *percentage* units (e.g. 4.5 = 4.5 %).  The config stores `minRewardsMaxSpread`
 * in *decimal price units* (e.g. 0.02 = 2 %).  This function divides
 * `rewardsMaxSpreadPct` by 100 before comparing, so callers can pass the raw API
 * value without pre-converting — and both Phase-2 and Phase-3 use the same logic.
 *
 * When `minDecimal` is undefined no floor is enforced.
 */
export function isRewardsMaxSpreadAcceptable(
  rewardsMaxSpreadPct: number,
  minDecimal: number | undefined,
): boolean {
  if (minDecimal === undefined) return true;
  return rewardsMaxSpreadPct / 100 >= minDecimal;
}

/**
 * Returns true when the reward period has not yet expired.
 *
 * If `rewardEndDate` is undefined (no configured end) the period is assumed
 * active.  Malformed date strings are treated as active (fail-open) so a
 * bad API value doesn't silently block a valid market.
 *
 * `now` defaults to `Date.now()` and can be injected for deterministic tests.
 */
export function isRewardPeriodActive(
  rewardEndDate: string | undefined,
  now: number = Date.now(),
): boolean {
  if (rewardEndDate === undefined) return true;
  const endMs = new Date(rewardEndDate).getTime();
  if (isNaN(endMs)) return true;
  return endMs >= now;
}

// ── Phase-3 post-CLOB predicates ─────────────────────────────────────────────
// These require CLOB or order-book data.

/**
 * Check whether the available capital is sufficient to place at least one
 * minimum-sized order at the worst-case price (0.90 USDC per token).
 *
 * Returns a discriminated union so the caller can attach `capitalNeeded` to
 * the skip record without recomputing it.
 *
 * When `bypass` is `true` (low-capital test mode) always returns `{ ok: true }`.
 */
export function checkCapitalSufficiency(
  capitalPerMarket: number,
  rewardsMinSize: number,
  bypass: boolean,
): { ok: true } | { ok: false; capitalNeeded: number } {
  if (bypass) return { ok: true };
  const worstCaseTokens = Math.floor(capitalPerMarket / 0.90);
  if (worstCaseTokens >= rewardsMinSize) return { ok: true };
  return { ok: false, capitalNeeded: Math.ceil(rewardsMinSize * 0.90) };
}

/**
 * Returns true when `gameStartTime` is non-null, i.e. the market has a
 * scheduled event start.  Long-term / futures markets (null `gameStartTime`)
 * have no natural exit signal and are not suitable for this LP strategy.
 *
 * Declared as a type predicate so TypeScript narrows the caller's binding to
 * `string` in the "truthy" branch (e.g. after an early-return guard).
 */
export function isEventScheduled(gameStartTime: string | null): gameStartTime is string {
  return gameStartTime !== null;
}

/**
 * Returns true when the event starts more than `thresholdMs` milliseconds in
 * the future.  Already-started events (`msUntilStart < 0`) always return false.
 *
 * `now` defaults to `Date.now()` and can be injected for deterministic tests.
 *
 * Precondition: `gameStartTime` is a valid, non-null ISO 8601 string.
 * Returns `false` if the date cannot be parsed (conservative / safe).
 */
export function isEventNotStartingTooSoon(
  gameStartTime: string,
  thresholdMs: number,
  now: number = Date.now(),
): boolean {
  const startMs = new Date(gameStartTime).getTime();
  if (isNaN(startMs)) return false;
  return startMs - now >= thresholdMs;
}

/**
 * Compute the expected s/v ratio for book-anchored pricing (ticksBehind = 0).
 *
 *   s = liveMarketSpread / 2        (half the current bid–ask spread)
 *   v = rewardsMaxSpreadDecimal     (max incentive spread in decimal price units)
 *   s/v = s / v
 *
 * Both arguments must be in the **same units** (decimal price, e.g. 0.04).
 * Returns `NaN` when `rewardsMaxSpreadDecimal` is zero.
 */
export function computeExpectedSvRatio(
  liveMarketSpread: number,
  rewardsMaxSpreadDecimal: number,
): number {
  if (rewardsMaxSpreadDecimal === 0) return NaN;
  return liveMarketSpread / (2 * rewardsMaxSpreadDecimal);
}

/**
 * Returns true when the expected s/v under book-anchored pricing is at or
 * below `maxSvRatio`.  A high s/v earns negligible rewards:
 *   score = ((1 − s/v))²  →  at s/v = 0.80, score = 0.04 ≈ zero.
 *
 * `liveMarketSpread` and `rewardsMaxSpreadDecimal` must both be in decimal
 * price units (e.g. 0.04, not 4).
 *
 * `maxSvRatio` defaults to 0.80.
 */
export function isSvRatioAcceptable(
  liveMarketSpread: number,
  rewardsMaxSpreadDecimal: number,
  maxSvRatio: number = 0.80,
): boolean {
  const sv = computeExpectedSvRatio(liveMarketSpread, rewardsMaxSpreadDecimal);
  if (isNaN(sv)) return true; // v = 0: no spread constraint, edge case — allow
  return sv <= maxSvRatio;
}

/**
 * Returns true when the market's maker fee rate is at or below `maxBps`.
 * When `maxBps` is undefined no cap is applied.
 *
 * `makerFeeRate` is in basis points (e.g. 0 for 0 bps, 1000 for 10 %).
 */
export function isMakerFeeAcceptable(
  makerFeeRate: number,
  maxBps: number | undefined,
): boolean {
  if (maxBps === undefined) return true;
  return makerFeeRate <= maxBps;
}
