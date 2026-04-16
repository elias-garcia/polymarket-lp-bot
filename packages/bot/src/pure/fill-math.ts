/**
 * Pure fill-math functions — no I/O, no side-effects, fully testable.
 *
 * These implement the core accounting formulas used after an LP maker order
 * is filled and the bot needs to dump the position and record P&L.
 *
 * Background on Polymarket WS trade events
 * ─────────────────────────────────────────
 * In a binary (YES/NO) market, every trade event includes:
 *   • `price`        — the TAKER's fill price (NOT necessarily our YES price)
 *   • `maker_orders` — one entry per maker order involved in the trade
 *
 * When someone buys NO (= sells YES to us), the taker's price is the NO price
 * (e.g. 0.60 for a trade at YES 0.40).  Using `msg.price` directly as our fill
 * price produces the complement (1 − p) and corrupts every downstream calculation.
 *
 * The correct fill price is always taken from `makerOrder.price` on OUR order(s).
 * `computeWeightedFillPrice` produces the size-weighted average across all of our
 * recognized maker fills in a single trade event.
 */

// ─── Weighted fill price ──────────────────────────────────────────────────────

/**
 * Compute the size-weighted average fill price across our maker order(s) in one
 * trade event.
 *
 * Use this instead of the top-level `msg.price` from the Polymarket WS trade
 * event.  In binary markets `msg.price` is the TAKER's price — for a BUY NO
 * taker it equals `1 − ourYesPrice`, making it completely wrong as our fill price.
 *
 * @param orders - Our recognized maker fills: `{ price, size }` per order.
 *   Usually a single entry (one LP order per market), but can be multiple
 *   when the taker sweeps several of our resting levels.
 * @returns Size-weighted average price, or 0 if the array is empty.
 */
export function computeWeightedFillPrice(
  orders: ReadonlyArray<{ price: number; size: number }>,
): number {
  if (orders.length === 0) return 0;
  let weightedSum = 0;
  let totalSize = 0;
  for (const { price, size } of orders) {
    weightedSum += price * size;
    totalSize += size;
  }
  return totalSize > 0 ? weightedSum / totalSize : 0;
}

// ─── Fill cost relative to mid ────────────────────────────────────────────────

/**
 * Compute the fill-cost relative to the market midpoint.
 *
 * Positive → fill was adverse (we bought above mid, or sold below mid).
 * Negative → fill was in our favour (rare for LP makers under normal conditions).
 * Zero     → fill exactly at mid.
 *
 * @param fillSide  - The side of OUR maker order ("BUY" or "SELL").
 * @param fillPrice - Our actual fill price (from `computeWeightedFillPrice`).
 * @param midpoint  - The market midpoint at the time of the fill.
 */
export function computeFillCost(
  fillSide: "BUY" | "SELL",
  fillPrice: number,
  midpoint: number,
): number {
  return fillSide === "BUY" ? fillPrice - midpoint : midpoint - fillPrice;
}

// ─── Spread cost (round-trip P&L) ─────────────────────────────────────────────

/**
 * Compute the total USDC cost of the fill + dump round-trip.
 *
 * This is the dollar loss (or gain, if negative) incurred by getting filled at
 * `fillPrice` and immediately unwinding at `dumpPrice`. Emitted on
 * `lp:dump-completed` for event logging and notifier output (no longer
 * tracked as running P&L — the LP bot is BUY-only and fill-trips the market
 * on every fill, so per-fill spread cost is a one-shot report).
 *
 * Formula: |fillPrice − dumpPrice| × size
 *
 * IMPORTANT: the size multiplier is mandatory.  Omitting it records a per-share
 * rate (e.g. 0.21) instead of a dollar amount (e.g. $162.61), making the UI
 * show near-zero losses on every fill.
 *
 * @param fillPrice - Our maker fill price (from `computeWeightedFillPrice`).
 * @param dumpPrice - The actual price at which the dump FAK was matched.
 * @param size      - Number of shares (tokens) filled and then dumped.
 * @returns Total spread cost in USDC (always ≥ 0).
 */
export function computeSpreadCost(
  fillPrice: number,
  dumpPrice: number,
  size: number,
): number {
  return Math.abs(fillPrice - dumpPrice) * size;
}

// ─── Dump direction ───────────────────────────────────────────────────────────

/**
 * Return the side needed to unwind a fill: reverse of our maker fill side.
 *
 * BUY fill → SELL to go flat.
 * SELL fill → BUY to go flat.
 */
export function dumpSideFor(fillSide: "BUY" | "SELL"): "BUY" | "SELL" {
  return fillSide === "BUY" ? "SELL" : "BUY";
}
