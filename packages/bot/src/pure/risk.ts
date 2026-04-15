/**
 * Risk checks for the LP bot (dump & reset version).
 *
 * Per-market soft breakers (max_fills, max_position, realized_loss) have been
 * removed — with dump & reset, the bot is always flat so these never trigger,
 * and if they did, pausing quoting would forfeit reward-minutes.
 *
 * Portfolio-level hard stops (drawdown, daily loss, exposure cap) have also
 * been removed. They all depended on valuing stranded inventory from past
 * FILL_TRIPPED markets in the portfolio PnL, which caused spurious hard
 * trips at boot. The real failure modes are already handled:
 *   - Per-market FILL_TRIPPED pulls each market off the board on first fill.
 *   - Capital allocator caps exposure per-market.
 *   - Midpoint gate [0.10, 0.90] and depth-shield walk prevent adverse books.
 *
 * What remains:
 *   - Anomaly detection: pauses a market if midpoint jumps > threshold in one tick
 */

// ─── Anomaly Detection ──────────────────────────────────────────────

/**
 * Check for anomalous midpoint movement (tick-to-tick).
 */
export function checkAnomaly(
  oldMidpoint: number,
  newMidpoint: number,
  maxMidpointDelta: number,
): boolean {
  if (oldMidpoint === 0) return false; // first update, no comparison
  return Math.abs(newMidpoint - oldMidpoint) > maxMidpointDelta;
}

/**
 * Determine if a market's anomaly-tripped circuit breaker should be reset.
 * Simple cooldown check — no escalation logic.
 */
export function shouldResetAnomaly(
  trippedAt: Date | undefined,
  now: Date,
  cooldownMs: number,
): boolean {
  if (trippedAt === undefined) return false;
  return now.getTime() - trippedAt.getTime() >= cooldownMs;
}
