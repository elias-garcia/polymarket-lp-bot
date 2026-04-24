/**
 * Pure helpers for unwind-engine price targeting.
 *
 * Kept separate from the engine so the decision logic can be unit-tested in
 * isolation without mocking the bus, adapters, or state store.
 *
 * ── Phase 1 (passive SELL) ──────────────────────────────────────────────────
 *
 * Goal: drain the position with a GTC postOnly SELL that actually fills within
 * the passive time budget, without ever becoming a taker.
 *
 *   passivePrice = max(bestAsk − tick, bestBid + tick)
 *
 * The `bestAsk − tick` term tick-improves on the current best ask whenever the
 * spread is wider than one tick (we become the new best ask, FIFO position 1).
 *
 * The `bestBid + tick` floor is cross-protection: any price at or below
 * bestBid would be a taker (the exchange would reject postOnly). In a 1-tick
 * spread book — bestAsk − tick == bestBid — the max() pins us to bestAsk, so
 * we join the existing bestAsk queue and wait for it to clear.
 *
 * There is intentionally NO avgFillPrice floor. The passive leg may fill
 * below entry. The stop-loss threshold (enforced by the caller as a separate
 * Phase-2 trigger) is the real downside guard. With an avgFillPrice floor,
 * a position opened at 39¢ in a market that subsequently moved to 38¢ would
 * be queued at 39¢ behind any existing orders at that price — effectively
 * ensuring the 2-hour timeout elapses before filling.
 *
 * ── Stop-loss / panic threshold ──────────────────────────────────────────────
 *
 * Separate from price targeting. The caller compares the fee-adjusted best
 * bid against avgFillPrice × (1 − stopLossThreshold). Computed by
 * `computePanicTrigger` so the logic stays in one place.
 */

export type OrderbookLevel = Readonly<{ price: number; size: number }>;

/** Result of computing the Phase-1 passive SELL price target. */
export type PassivePriceResult =
  | {
      ok: true;
      /** The tick-aligned price to sign the GTC postOnly SELL at. */
      price: number;
      /**
       * "improve" means we tick-improved on the bestAsk (became new bestAsk).
       * "join" means the spread was one tick — we post at bestAsk and queue.
       */
      mode: "improve" | "join";
    }
  | {
      ok: false;
      reason: "empty_asks" | "out_of_range";
    };

/**
 * Round a price UP to the nearest tick of the given grid size.
 *
 * Mirrors `pure/dump.ts#ceilToTick` — duplicated here to keep this module
 * free of cross-imports. The inverted-scale form avoids the classic
 * `Math.ceil(x * 100) / 100` floating-point drift.
 */
export function ceilToTick(price: number, tickSize: number): number {
  if (!(tickSize > 0)) throw new Error(`ceilToTick: invalid tickSize ${tickSize.toString()}`);
  const inv = Math.round(1 / tickSize);
  return Math.ceil(price * inv) / inv;
}

/**
 * Compute the Phase-1 passive SELL price target.
 *
 *   price = max(bestAsk − tick, bestBid + tick, tickSize)
 *
 * Bounds:
 *   • bestBid + tick  — cross protection (never taker).
 *   • tickSize        — degenerate floor (prices must be strictly positive).
 *   • price < 1       — probability cap (binary markets top out at 1).
 *
 * Returns `ok: false` when:
 *   • asks array is empty (nothing to improve on this tick).
 *   • the computed price falls outside the exchange's [tick, 1) range.
 *     (Should only happen on pathological books; the caller logs and skips.)
 */
export function computePassivePrice(
  bids: ReadonlyArray<OrderbookLevel>,
  asks: ReadonlyArray<OrderbookLevel>,
  tickSize: number,
): PassivePriceResult {
  if (asks.length === 0) return { ok: false, reason: "empty_asks" };

  const bestAsk = asks[0]!.price;
  const bestBid = bids[0]?.price;

  const aggressivePassive = bestAsk - tickSize;
  const minPassive = bestBid !== undefined ? bestBid + tickSize : aggressivePassive;
  const rawPrice = Math.max(aggressivePassive, minPassive, tickSize);
  const price = ceilToTick(rawPrice, tickSize);

  if (price <= 0 || price >= 1) {
    return { ok: false, reason: "out_of_range" };
  }

  // Determine mode for observability: did we tick-improve, or did we join?
  // Inexact equality would fail on floating-point drift, so compare against
  // the ceilToTick'd bestAsk to be safe.
  const bestAskSnapped = ceilToTick(bestAsk, tickSize);
  const mode: "improve" | "join" = price < bestAskSnapped ? "improve" : "join";

  return { ok: true, price, mode };
}

/**
 * Compute the stop-loss panic threshold and decide whether to escalate.
 *
 *   floor  = avgFillPrice × (1 − stopLossThreshold)
 *   panic  = bestBid × (1 − takerFeeRate) < floor
 *
 * The takerFeeRate adjustment reflects what we'd actually net if we FAK'd at
 * the current best bid. Skipping the fee adjustment means the trigger fires
 * later than the operator's configured loss tolerance would imply.
 *
 * @param bestBid             - Current best bid (top of the bid book).
 * @param avgFillPrice        - Position's weighted average entry price.
 * @param stopLossThreshold   - Max acceptable unrealized loss as a fraction
 *                              of avgFillPrice (0–1). E.g. 0.05 = 5%.
 * @param takerFeeRate        - Taker fee rate as a fraction (0–1). 0 for
 *                              fee-free markets.
 */
/**
 * Compute the realized-P&L scenarios shown on the cockpit card.
 *
 *   passivePct = (passivePrice − avgFillPrice) / avgFillPrice
 *   fakPct     = (bestBid       − avgFillPrice) / avgFillPrice
 *
 * Both are unsigned fractions (e.g. −0.0412 for a 4.12% loss). `null` inputs
 * propagate to `null` outputs so the UI renders "—".
 *
 * Polymarket taker fees exist but are intentionally ignored here: the maker
 * rebate program returns ~20–25% of the bot's maker-side notional as USDC,
 * which on net dwarfs the per-FAK taker cost of 0.03–0.072% × p(1−p). Folding
 * a taker-fee term into this calculation would make the displayed P&L
 * pessimistically biased without changing any real decision.
 */
export function computeExitPnlPcts({
  avgFillPrice,
  passivePrice,
  bestBid,
}: {
  avgFillPrice: number;
  passivePrice: number | null;
  bestBid: number | null;
}): { passivePct: number | null; fakPct: number | null } {
  if (!(avgFillPrice > 0)) {
    return { passivePct: null, fakPct: null };
  }
  const passivePct =
    passivePrice !== null ? (passivePrice - avgFillPrice) / avgFillPrice : null;
  const fakPct =
    bestBid !== null ? (bestBid - avgFillPrice) / avgFillPrice : null;
  return { passivePct, fakPct };
}

/**
 * Walk the bid book top-down and compute the volume-weighted average
 * clearing price for selling `size` tokens into it. Mirrors Polymarket's
 * FAK matching behaviour: the taker consumes the best bid first, then
 * the next-best, until the requested size is matched or the book is
 * exhausted.
 *
 * Returns:
 *   • avgPrice      — totalUsdc / matchedSize, or 0 when nothing matched.
 *   • matchedSize   — tokens the book could actually absorb (≤ size).
 *   • allFilled     — true when matchedSize == size (book was deep enough).
 *   • worstPrice    — the deepest bid price we'd touch (last level walked).
 *
 * Used by:
 *   • `computePanicTrigger` — depth-aware stop-loss. Comparing bestBid
 *     alone is optimistic when the top of the book is thin; the walked
 *     avg reflects what a full-size FAK would actually clear at.
 *   • Cockpit card — shows "FAK avg X¢ → Y%" scenario to the operator.
 */
export function walkBidsForSize(
  bids: ReadonlyArray<OrderbookLevel>,
  size: number,
): {
  avgPrice: number;
  matchedSize: number;
  allFilled: boolean;
  worstPrice: number;
} {
  if (bids.length === 0 || !(size > 0)) {
    return { avgPrice: 0, matchedSize: 0, allFilled: false, worstPrice: 0 };
  }
  let remaining = size;
  let totalUsdc = 0;
  let matched = 0;
  let worstPrice = bids[0]!.price;
  for (const bid of bids) {
    if (remaining <= 0) break;
    const take = Math.min(bid.size, remaining);
    totalUsdc += take * bid.price;
    matched += take;
    worstPrice = bid.price;
    remaining -= take;
  }
  if (matched <= 0) {
    return { avgPrice: 0, matchedSize: 0, allFilled: false, worstPrice: 0 };
  }
  return {
    avgPrice: totalUsdc / matched,
    matchedSize: matched,
    allFilled: matched >= size - 1e-9,
    worstPrice,
  };
}

/**
 * Depth-aware stop-loss panic trigger.
 *
 *   floor       = avgFillPrice × (1 − stopLossThreshold)
 *   walkedAvg   = volume-weighted avg clearing price for a full-size FAK
 *                 (top-down book walk over `positionSize` tokens)
 *   panic       = walkedAvg < floor
 *
 * Walking the book — instead of just comparing `bestBid` against the floor —
 * matters when the top of the book is thinner than the position. A 100-token
 * bestBid followed by a deeper level at a worse price drags the true
 * execution avg well below bestBid. With the depth-aware trigger, the engine
 * escalates to a FAK at the same moment the cockpit's walked avg crosses the
 * stop-loss floor, rather than waiting for bestBid itself to cross and
 * getting caught by surprise by the worse-than-bestBid avg fill.
 *
 * Taker fees are intentionally ignored: the maker rebate program pays
 * ~20–25% of maker notional back as USDC, offsetting the 0.03–0.072% ×
 * p(1−p) per-FAK taker cost by orders of magnitude on a normally-
 * functioning LP strategy.
 *
 * When the book can't absorb the full size (`allFilled === false`) the
 * walked avg still reflects the matched portion's realized price, so we
 * panic based on what the book WOULD clear. If the book is so thin that
 * nothing matches, we don't panic — there's nothing to dump into anyway.
 */
export function computePanicTrigger(
  bids: ReadonlyArray<OrderbookLevel>,
  positionSize: number,
  avgFillPrice: number,
  stopLossThreshold: number,
): {
  panic: boolean;
  floor: number;
  walkedAvg: number | undefined;
  matchedSize: number;
  allFilled: boolean;
} {
  const floor = avgFillPrice * (1 - stopLossThreshold);
  if (bids.length === 0 || !(positionSize > 0)) {
    return {
      panic: false,
      floor,
      walkedAvg: undefined,
      matchedSize: 0,
      allFilled: false,
    };
  }
  const walk = walkBidsForSize(bids, positionSize);
  if (walk.matchedSize <= 0) {
    return {
      panic: false,
      floor,
      walkedAvg: undefined,
      matchedSize: 0,
      allFilled: false,
    };
  }
  return {
    panic: walk.avgPrice < floor,
    floor,
    walkedAvg: walk.avgPrice,
    matchedSize: walk.matchedSize,
    allFilled: walk.allFilled,
  };
}
