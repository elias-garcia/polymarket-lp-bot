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
 * Resolve the unified market deadline by picking whichever of
 * `gameStartTime` (sports kickoff) or `endDateIso` (formal resolution
 * date for tournament/season markets) is sooner.
 *
 * Match markets typically have only `gameStartTime` (game starts in
 * hours, market resolves shortly after). Season-winner / futures
 * markets typically have only `endDateIso` (resolves at end of season).
 * Some markets carry both — we use the soonest because the bot needs
 * to time-box exposure to the EARLIEST exit signal, which is when
 * adverse-information risk peaks.
 *
 * Returns null if neither is set (long-term futures with no formal
 * deadline — rejected by `isEventScheduled` downstream).
 */
export function resolveMarketDeadline(
  gameStartTime: string | null,
  endDateIso: string | null,
): string | null {
  const gMs = gameStartTime !== null ? new Date(gameStartTime).getTime() : NaN;
  const eMs = endDateIso !== null ? new Date(endDateIso).getTime() : NaN;
  const gValid = !isNaN(gMs);
  const eValid = !isNaN(eMs);
  if (gValid && eValid) return gMs <= eMs ? gameStartTime : endDateIso;
  if (gValid) return gameStartTime;
  if (eValid) return endDateIso;
  return null;
}

/**
 * Returns true when the market has a known deadline — either a
 * scheduled event start (sports kickoff) or a formal resolution date
 * (season-winner / tournament markets). Markets without either signal
 * have no natural exit and are not suitable for this LP strategy.
 *
 * Declared as a type predicate so TypeScript narrows the caller's binding to
 * `string` in the "truthy" branch (e.g. after an early-return guard).
 */
export function isEventScheduled(deadline: string | null): deadline is string {
  return deadline !== null;
}

/**
 * Returns true when the deadline is more than `thresholdMs` milliseconds in
 * the future. Already-passed deadlines (`msUntilDeadline < 0`) always return
 * false.
 *
 * `now` defaults to `Date.now()` and can be injected for deterministic tests.
 *
 * Precondition: `deadline` is a valid, non-null ISO 8601 string (typically
 * the output of `resolveMarketDeadline`).
 * Returns `false` if the date cannot be parsed (conservative / safe).
 */
export function isEventNotStartingTooSoon(
  deadline: string,
  thresholdMs: number,
  now: number = Date.now(),
): boolean {
  const deadlineMs = new Date(deadline).getTime();
  if (isNaN(deadlineMs)) return false;
  return deadlineMs - now >= thresholdMs;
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

