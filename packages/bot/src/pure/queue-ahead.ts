/**
 * Side-agnostic queue-ahead computation for two-sided quoting.
 *
 * The bot's resting BUY order on either side (YES or NO) is protected by
 * the depth queued strictly ahead of it in FIFO order. This module
 * computes that protection in USDC for any bid-oriented level array — so
 * the same helper works on raw YES bids (YES leg) and on the mirrored
 * book where YES asks become NO bids at 1 − p (NO leg).
 *
 * Two cases are handled:
 *
 *   1. **Active order present** — strip our own size from the book at the
 *      placement tick (the merged-book public snapshot includes us, but
 *      we don't shield ourselves), then sum depth at prices ≥ our price.
 *
 *   2. **No order yet** — simulate placement via `shieldedBidPrice` against
 *      the supplied side-specific shield. Sum depth ahead of that price.
 *      Falls back to depth AT best bid when the shield is unsatisfiable
 *      (FIFO peers we'd queue behind if we placed there).
 *
 * Returns 0 when the book is empty or stripping our order leaves nothing.
 *
 * Why this lives in `pure/`:
 *   • Used by the scanner's `evaluate()` (queueAheadUsdc + noQueueAheadUsdc).
 *   • Same composition is conceptually used at runtime by the order-manager
 *     when it walks the depth shield.
 * Centralising the logic here keeps the scanner's pre-trade estimate
 * algebraically identical to what the order-manager actually quotes —
 * so a market the scanner admits is a market the runtime will place on.
 */

import type { OrderbookLevel } from "../domain/market";
import {
  computeQueueAheadUsdc,
  lookupFromArray,
  shieldedBidPrice,
} from "./depth-shield";
import { stripBotBuyOrder } from "./dump";

export type ActiveBuyOrder = {
  /** Our resting BUY price in the side's native price space (YES or NO USDC). */
  price: number;
  /** Remaining size in tokens. */
  remainingSize: number;
};

/**
 * Compute USDC queued strictly ahead of our (real or hypothetical) BUY
 * placement on a single bid-oriented level array.
 *
 * @param rawBids       Bid-oriented levels (raw YES bids, or mirrored NO bids).
 *                      Must be sorted descending by price.
 * @param bestBid       Best bid price for THIS side (YES bestBid, or mirrored
 *                      NO bestBid = 1 − yesBestAsk).
 * @param bestAsk       Best ask price for THIS side (YES bestAsk, or mirrored
 *                      NO bestAsk = 1 − yesBestBid). Used to clamp the shield
 *                      walk inside the rewards zone.
 * @param tickSize      Market tick (e.g. 0.01).
 * @param rewardsMaxSpread  Rewards zone half-width in price units (0–1).
 * @param shieldUsdc    This SIDE'S shield threshold in this side's USDC space.
 *                      Sized off the side-specific 12h flow × multiplier.
 * @param activeBuy     Our resting BUY on this side, if any. When provided,
 *                      our size is stripped from the book before walking.
 */
export function computeQueueAheadOnSide(
  rawBids: ReadonlyArray<OrderbookLevel>,
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  activeBuy: ActiveBuyOrder | undefined,
): number {
  // Active order — strip our resting BUY before measuring protection so we
  // never count ourselves as shield depth. Walk depth at-and-above our
  // price (FIFO peers + better-priced orders).
  if (activeBuy !== undefined) {
    const bidsForQueue = stripBotBuyOrder(rawBids, activeBuy.price, activeBuy.remainingSize);
    if (bidsForQueue.length === 0) return 0;
    const bestBidForQueue = bidsForQueue[0]!.price;
    const lookup = lookupFromArray(bidsForQueue, tickSize);
    return computeQueueAheadUsdc(bestBidForQueue, activeBuy.price, tickSize, lookup);
  }
  if (rawBids.length === 0) return 0;
  const lookup = lookupFromArray(rawBids, tickSize);

  // No active order — simulate placement via the side's shield walk. If
  // the shield is satisfied, the walker returns the placement price; sum
  // depth ahead of it. If it's unsatisfiable (no in-zone tick has enough
  // cumulative depth), fall back to depth AT best bid: those are the
  // FIFO peers we'd queue behind if we placed there. This gives the
  // scanner a non-zero, honest queue-ahead value rather than a misleading
  // $0 on markets with clear book depth.
  const hypotheticalPrice = shieldedBidPrice(
    bestBid,
    bestBid,
    bestAsk,
    tickSize,
    rewardsMaxSpread,
    shieldUsdc,
    lookup,
  );
  if (hypotheticalPrice !== null) {
    return computeQueueAheadUsdc(bestBid, hypotheticalPrice, tickSize, lookup);
  }
  return computeQueueAheadUsdc(bestBid, bestBid, tickSize, lookup);
}
