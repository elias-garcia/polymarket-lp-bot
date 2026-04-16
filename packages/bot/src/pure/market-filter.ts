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

// ── Hysteresis predicates (scan-time anti-churn guards) ──────────────────────
// Used by the scanner engine to avoid rotating actives on noisy score changes.
// Each predicate is a tiny pure decision; the engine composes them around its
// own record-keeping (removal timestamps, activation timestamps).

/**
 * Returns true when `challengerScore` beats `incumbentScore` by at least
 * `marginPct` percent of the incumbent's score.
 *
 * Threshold: challenger must exceed `incumbent × (1 + marginPct/100)`.
 * Boundary cases:
 *   • Non-positive incumbent (≤0) → any strictly greater challenger evicts.
 *     A non-positive incumbent is never worth defending with a margin.
 *   • `marginPct = 0` → degenerates to strict `>` (no hysteresis).
 *   • Non-finite inputs → returns false (conservative — never evict on NaN).
 */
export function canEvictByScore(
  incumbentScore: number,
  challengerScore: number,
  marginPct: number,
): boolean {
  if (!Number.isFinite(incumbentScore) || !Number.isFinite(challengerScore)) return false;
  if (!Number.isFinite(marginPct) || marginPct < 0) return false;
  if (incumbentScore <= 0) return challengerScore > incumbentScore;
  return challengerScore > incumbentScore * (1 + marginPct / 100);
}

/**
 * Returns true when a market is still inside its post-removal cooldown
 * window and must not be re-added yet.
 *
 * Boundary cases:
 *   • `removedAt === undefined` → never removed (or engine restarted) → false.
 *   • `cooldownMs <= 0` → no cooldown configured → false.
 *   • `now - removedAt < cooldownMs` → still cooling down → true.
 *   • `now - removedAt >= cooldownMs` → cooldown expired → false.
 *
 * `now` defaults to `Date.now()` and can be injected for deterministic tests.
 */
export function isInRemovalCooldown(
  removedAt: number | undefined,
  cooldownMs: number,
  now: number = Date.now(),
): boolean {
  if (removedAt === undefined) return false;
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return false;
  return now - removedAt < cooldownMs;
}

/**
 * Per-field reward parameters compared by the update-deadband predicate.
 */
export type RewardParams = Readonly<{
  ratePerDay: number;
  competitiveness: number;
  rewardsMaxSpread: number;
}>;

/**
 * Returns true when any of the tracked reward params changed by more than
 * `deadbandPct` percent relative to its current value. Used to suppress
 * `toUpdate` noise — tiny API ticks (e.g. a 0.1% competitiveness wiggle)
 * shouldn't cascade into order-manager re-quotes.
 *
 * A field comparison uses `|proposed - current| / max(|current|, epsilon)`
 * where epsilon prevents divide-by-zero when the current value is zero.
 * When current is exactly 0 and proposed is non-zero, the field is treated
 * as changed (any departure from zero is meaningful).
 *
 * Boundary cases:
 *   • `deadbandPct <= 0` → any inequality counts as changed (no deadband).
 *   • Non-finite `deadbandPct` → treated as 0 (no deadband).
 *   • Non-finite field values → treated as changed (conservative).
 */
export function hasParamsChangedBeyondDeadband(
  current: RewardParams,
  proposed: RewardParams,
  deadbandPct: number,
): boolean {
  const band = Number.isFinite(deadbandPct) && deadbandPct > 0 ? deadbandPct : 0;
  const fields: ReadonlyArray<keyof RewardParams> = [
    "ratePerDay",
    "competitiveness",
    "rewardsMaxSpread",
  ];
  for (const f of fields) {
    const c = current[f];
    const p = proposed[f];
    if (!Number.isFinite(c) || !Number.isFinite(p)) return true;
    if (c === p) continue;
    if (c === 0) return true; // any departure from zero is meaningful
    const pctChange = (Math.abs(p - c) / Math.abs(c)) * 100;
    if (pctChange > band) return true;
  }
  return false;
}
