/**
 * Pure helper for the periodic orphan-order reconcile.
 *
 * An "orphan order" is an order live on Polymarket that the bot has lost
 * track of locally. Three failure modes produce orphans in production:
 *
 *   1. Cross-market orphan — a market gets removed from the active set
 *      (`market:removed` event), the cancel-all sweep doesn't fully take
 *      (Polymarket gateway race / partial batch / etc.), and the bot's
 *      in-memory `state.markets[mid]` is wiped before all orders died.
 *      The orderId is no longer in any `activeOrders` map.
 *
 *   2. Same-market orphan — within a still-tracked market, the bot called
 *      `cancelOrder(X)` and got back "cancelled". Local state dropped X
 *      from `activeOrders`. But X is actually still live on Polymarket
 *      (cancel-said-success-but-actually-not). The orderId is in
 *      `getOpenOrders` but not in any local tracking.
 *
 *   3. In-flight POST race — bot just signed and POST'd a fresh order;
 *      Polymarket has it but the bot's `activeOrders` update hasn't
 *      landed yet. The orderId is "untracked" RIGHT NOW but will be
 *      tracked within milliseconds. NOT actually an orphan.
 *
 * The helper distinguishes case 3 from cases 1 and 2 via a grace
 * window: if `now − createdAt < graceWindowMs`, the order is recent
 * enough that we assume the local state is still catching up, and we
 * skip it. Anything older than that window is genuinely an orphan
 * (because the bot would have had plenty of time to register it).
 *
 * The helper does NOT distinguish between case 1 and case 2 — both
 * present identically as "live on Polymarket, not in tracked set",
 * and both want the same treatment (cancel them).
 */

export type OpenOrderForOrphanCheck = Readonly<{
  /** Polymarket order ID (hex). */
  id: string;
  /** Unix-second timestamp from data-api / CLOB getOpenOrders. */
  createdAt: number;
}>;

/**
 * Diff `open` (source of truth from Polymarket) against `tracked` (the
 * union of every orderId the bot believes it owns) and return everything
 * that's:
 *   • live on Polymarket,
 *   • NOT in the tracked set, AND
 *   • old enough to bypass the in-flight grace window.
 *
 * `nowSec` is injectable for deterministic tests.
 */
export function findOrphanOrders<T extends OpenOrderForOrphanCheck>(
  open: ReadonlyArray<T>,
  tracked: ReadonlySet<string>,
  graceWindowMs: number,
  nowSec: number = Date.now() / 1000,
): ReadonlyArray<T> {
  const graceWindowSec = graceWindowMs / 1_000;
  return open.filter((o) => {
    if (tracked.has(o.id)) return false;
    if (nowSec - o.createdAt < graceWindowSec) return false;
    return true;
  });
}
