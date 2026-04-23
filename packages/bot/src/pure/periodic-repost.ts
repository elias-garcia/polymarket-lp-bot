/**
 * Periodic cancel-and-repost — pure helpers.
 *
 * The order-manager engine schedules, per market, a periodic cancel of every
 * resting LP order so the next reconcile tick places a fresh one. This bounds
 * how long our order can be queue-stale: on Polymarket the WS market channel
 * does NOT broadcast cancels by other LPs, so the FIFO position we observed at
 * placement time silently degrades as the queue drains around us. Re-posting
 * every N seconds caps that staleness at N and directly reduces the unwanted-
 * fill rate when stacked with the depth shield.
 *
 * To avoid two problems we don't want:
 *   1. The whole fleet reposting in lockstep at `t % intervalMs === 0`, which
 *      would produce a pulsing "LP void" every interval and look adversarial
 *      to any reward-snapshot process.
 *   2. Any one market firing at the `:00` second of the minute — the most
 *      obvious candidate for a reward snapshot cadence.
 *
 * …we derive a deterministic per-market offset in seconds from the marketId
 * string and constrain it to `[1, intervalSec - 1]` (so no market fires at
 * second :00 when intervalSec divides 60).
 */

/**
 * 32-bit FNV-1a hash of an ASCII string. Deterministic, no deps, and the
 * avalanche behaviour is good enough for spreading marketIds across buckets.
 *
 * Returns an unsigned 32-bit integer.
 */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    // FNV prime = 16777619. Using Math.imul to keep the multiplication in i32.
    h = Math.imul(h, 0x01000193);
  }
  // Convert back to unsigned 32-bit.
  return h >>> 0;
}

/**
 * Compute the per-market offset in seconds for the periodic repost timer.
 *
 * Given a marketId and a base interval in seconds, returns an integer in
 * `[1, intervalSec - 1]`. The `:00` second is explicitly excluded so no
 * market ever fires on a minute boundary where reward snapshots are most
 * likely to land.
 *
 * Deterministic: the same marketId always yields the same offset.
 *
 * @param marketId - The market identifier used as hash input.
 * @param intervalSec - Base timer interval in seconds (must be ≥ 2).
 * @returns Integer offset in `[1, intervalSec - 1]`.
 */
export function computePeriodicOffsetSec(marketId: string, intervalSec: number): number {
  if (intervalSec < 2) {
    // Degenerate — with a 1-second interval there is no slot other than :00.
    // Return 0 and let the caller decide what to do (in practice, intervalSec is
    // derived from a ≥ 1s config interval, so this is a safety net only).
    return 0;
  }
  const h = fnv1a32(marketId);
  // Map into [0, intervalSec - 2] then shift by +1 → [1, intervalSec - 1].
  // This excludes 0 (i.e. the `:00` second when intervalSec divides 60).
  const span = intervalSec - 1;
  return (h % span) + 1;
}

/**
 * Compute the millisecond delay from `nowMs` to the next time the market's
 * periodic timer should fire, given its base interval and per-market offset.
 *
 * Aligns the timer to wall-clock seconds (not `start()` time) so the offset
 * is stable across restarts — useful when correlating the "periodic" cancel
 * logs to a predictable schedule.
 */
export function computeInitialDelayMs(
  nowMs: number,
  intervalMs: number,
  offsetSec: number,
): number {
  const offsetMs = offsetSec * 1000;
  const modulo = ((nowMs - offsetMs) % intervalMs + intervalMs) % intervalMs;
  // Distance to the next fire = intervalMs - modulo (in [1, intervalMs]).
  // Never return 0 — we don't want to fire at the exact instant start() runs.
  const delay = intervalMs - modulo;
  return delay === 0 ? intervalMs : delay;
}
