/**
 * Pure helpers for dump order price selection.
 *
 * Kept separate from the I/O-heavy fill-handler-engine so it can be unit-tested
 * in isolation without mocking the bus, adapters, or state store.
 *
 * ── Context ─────────────────────────────────────────────────────────────────
 *
 * The LP bot exclusively places BUY (maker) orders. When a BUY fill opens a
 * position, the unwind engine drains it with a passive SELL (Phase 1) or, when
 * the stop-loss trigger fires, a FAK SELL (Phase 2).
 *
 * `selectDumpPrice` is used by Phase 2 only. The stop-loss trigger decision
 * lives in `pure/unwind-price.ts#computePanicTrigger`; by the time we get
 * here, the caller has already decided a Phase-2 attempt is warranted.
 *
 * ── Orderbook direction convention ──────────────────────────────────────────
 *
 * getOrderbook() returns bids sorted highest → lowest:
 *   bids[0]    = highest bid = best price for our SELL dump (most USDC received)
 *   bids[last] = lowest bid  = worst price (deepest stub)
 *
 * ── Price selection logic ───────────────────────────────────────────────────
 *
 *   if bestBid < floor: refuse (wait for the book to recover)
 *   else dumpPrice = max(worstBid, floor)
 *
 * `floor` is the minimum acceptable clearing price. Two concrete forms:
 *
 *   Panic-triggered dump:
 *     floor = fillPrice × (1 − stopLossThreshold − maxDumpSlippage)
 *     The slippage band sits BELOW the stop-loss trigger so refusal and
 *     trigger never fire at the same bestBid — no deadlock.
 *
 *   Forced exit (pre-event timeout, market-removed, fallback timeout):
 *     floor = 0
 *     These paths must drain the position regardless of book quality, so
 *     the refusal is disabled. The FAK sweeps at worstBid.
 *
 * Clamping dumpPrice to the floor means bids below the floor are NOT
 * matched — the exchange only fills SELLs at prices ≥ the FAK's limit.
 * This naturally excludes stubs (e.g. a lone 1¢ bid in a 50¢ book) from
 * the sweep without any depth-walking.
 */

export type OrderbookLevel = Readonly<{ price: number; size: number }>;

/** Result of selectDumpPrice — either proceed with a computed price or abort. */
export type DumpPriceDecision =
  | {
      proceed: true;
      /** Price to sign the FAK SELL order at. */
      dumpPrice: number;
      /** Best available bid (bids[0] = highest bid). */
      bestPrice: number;
      /** Worst available bid (bids[last] = lowest bid). */
      worstPrice: number;
      /**
       * Whether the slippage floor was binding (worstBid fell below the floor
       * and was clamped). Informational — surfaced on logs and the FAK
       * lifecycle telegram.
       */
      floorClamped: boolean;
    }
  | {
      proceed: false;
      /** Why the dump was rejected. */
      reason: "empty_book" | "slippage_exceeded";
      /** Best available bid at decision time (undefined when book is empty). */
      bestPrice: number | undefined;
    };

/**
 * Remove the bot's own resting BUY order from a bid snapshot before running
 * the dump-liquidity check.
 *
 * When a BUY fill occurs, the bot's resting order is consumed — it cannot be
 * dumped into. If the book is passed raw (including our order), the dump check
 * would count our own liquidity as available post-fill depth, which is wrong.
 *
 * Algorithm:
 *  1. Find the price level that matches our order price.
 *  2. Subtract our remaining size from that level's size.
 *  3. Drop the level if its remaining size ≤ 0 (we were the sole maker).
 *  4. All other levels are returned unchanged.
 *
 * @param bids           - Raw bid-side levels from getOrderbook() (highest → lowest).
 * @param botOrderPrice  - Price of the bot's resting BUY order.
 * @param botOrderSize   - Remaining (unfilled) size of the bot's BUY order.
 *
 * @returns Adjusted bid array with the bot's contribution removed.
 */
export function stripBotBuyOrder(
  bids: ReadonlyArray<OrderbookLevel>,
  botOrderPrice: number,
  botOrderSize: number,
): ReadonlyArray<OrderbookLevel> {
  return bids
    .map((b) =>
      b.price === botOrderPrice
        ? { price: b.price, size: b.size - botOrderSize }
        : b,
    )
    .filter((b) => b.size > 0);
}

/**
 * Pre-entry dump liquidity check — run at market selection time.
 *
 * When a BUY LP order is filled, the bot immediately places a FAK SELL to exit.
 * That dump needs BID liquidity at a price close to the fill price. In thin markets
 * the best bid is the ONLY meaningful bid — once it is consumed by the fill, the
 * next level may be a stub at 10¢ in a 52¢ market, causing `selectDumpPrice` to
 * abort the dump and fall back to ASK-only quoting.
 *
 * This function enforces two independent guards:
 *
 *   PRICE guard (always active):
 *   - Simulated fill price ≈ bestBid (conservative upper bound)
 *   - minDumpPrice = bestBid × (1 − stopLossThreshold)
 *   - Pass: there is at least one bid level strictly below bestBid at ≥ minDumpPrice
 *   - Fail: only the best bid level exists, OR the next level is below minDumpPrice
 *
 *   SIZE guard (active when minRequiredSize is provided):
 *   - Sums the total token depth of all bid levels with price ≥ minDumpPrice.
 *   - Pass: total available size ≥ minRequiredSize.
 *   - Fail: insufficient depth to absorb the expected fill.
 *
 * The size guard prevents a subtle false-positive: a market can pass the price
 * check (next bid level is within slippage tolerance) yet have only a few tokens
 * at that level — far too little to absorb a full position dump. Without this
 * check the bot enters the market, gets filled, and finds the FAK can only
 * partially fill, leaving it holding stranded inventory.
 *
 * Example (Alycia Parks bug):
 *   Bot order: 3,300 tokens @ 61¢. After stripping:
 *     61¢ → 2,100 other tokens, 60¢ → 100 tokens
 *   minDumpPrice = 61 × 0.975 = 59.475¢.
 *   Price check: 60¢ ≥ 59.475¢ → PASS (old behaviour — false positive).
 *   Size check:  2,100 + 100 = 2,200 < 3,300 → FAIL (correct rejection).
 *
 * @param bids             - Bid-side levels from getOrderbook(): highest → lowest.
 *                           Must already have the bot's own order stripped via
 *                           stripBotBuyOrder() before calling this function.
 * @param stopLossThreshold  - Same value used by selectDumpPrice (0–1).
 * @param minRequiredSize  - Minimum token depth needed above the floor. Pass the
 *                           bot's order size (or estimated fill size). Omit / pass
 *                           undefined to skip the size guard.
 *
 * @returns true if both guards pass; false if either rejects.
 */
export function hasSufficientDumpLiquidity(
  bids: ReadonlyArray<OrderbookLevel>,
  stopLossThreshold: number,
  minRequiredSize?: number,
): boolean {
  if (bids.length === 0) return false;

  const bestBid = bids[0]!.price;
  const minDumpPrice = bestBid * (1 - stopLossThreshold);

  // ── Price guard ──────────────────────────────────────────────────────────
  // Find the first bid level that is strictly below the best bid.
  // After the fill, the best-bid level is consumed by the taker. The dump FAK
  // will see only levels strictly below. Many stacked orders at the same price
  // are all consumed together, so we skip them with the strict-less-than check.
  const nextLevel = bids.find((b) => b.price < bestBid);

  if (nextLevel === undefined) {
    // Only one price level in the entire book — the dump would find no bids.
    return false;
  }

  if (nextLevel.price < minDumpPrice) {
    return false;
  }

  // ── Size guard ───────────────────────────────────────────────────────────
  // Sum all bid depth at prices ≥ minDumpPrice. This is the total size the
  // FAK SELL can absorb. If it is less than the expected fill size the dump
  // will only partially fill and leave stranded inventory.
  //
  // Note: this intentionally includes the bestBid level itself. Even if the
  // fill consumes some orders at that level, other makers at the same price
  // may remain, and they are valid dump targets.
  if (minRequiredSize !== undefined && minRequiredSize > 0) {
    const availableSize = bids
      .filter((b) => b.price >= minDumpPrice)
      .reduce((sum, b) => sum + b.size, 0);

    if (availableSize < minRequiredSize) {
      return false;
    }
  }

  return true;
}

/**
 * Round a raw dump price UP to the nearest cent (2 decimal places).
 *
 * The exchange enforces strict amount precision for FAK orders:
 *   - SELL maker_amount (YES tokens)   : max 2 decimal places
 *   - SELL taker_amount (USDC received): max 4 decimal places
 *
 * `taker_amount = size × price`. With `size` at most 2dp, price must be at most
 * 2dp to guarantee `taker_amount ≤ 4dp`. Otherwise a price like 0.3997 with
 * size 7.68 gives taker_amount = 3.069696 (6dp) and the order is rejected.
 *
 * Ceiling (not floor) is used so the price stays at or above the raw value,
 * which means we stay at or above the slippage floor — never accidentally
 * signing at a price we explicitly rejected as too cheap.
 *
 * Examples:
 *   0.3997  → 0.40  (floating-point artifact of fillPrice × (1 − slippage))
 *   0.40    → 0.40  (already a whole cent — no change)
 *   0.3900  → 0.39  (already a whole cent — no change)
 */
export function ceilToCent(price: number): number {
  return Math.ceil(price * 100) / 100;
}

/**
 * Round a raw dump price UP to the nearest tick of the given tickSize.
 *
 * Polymarket markets have per-market tick grids (0.01 is most common but
 * 0.001 is also used on narrow-range markets). `ceilToCent` is a 0.01-hardcoded
 * specialization; this generalizes to any grid by inverting the tickSize to
 * avoid floating-point drift.
 *
 * Ceiling (not floor) is used so the price stays at or above the raw value,
 * which means we stay at or above the slippage floor — never signing below
 * a price we explicitly rejected.
 *
 * Examples (tickSize = 0.01):
 *   0.3997 → 0.40   0.40 → 0.40   0.41 → 0.41
 * Examples (tickSize = 0.001):
 *   0.3997 → 0.400  0.4001 → 0.401
 */
/**
 * Polymarket's price grid maxes out at 4 decimal places (smallest tick is
 * 0.0001). Working in integer 1/10000ths means we never produce or compare
 * floats whose `.toString()` carries trailing dust like
 * `0.29000000000000004`, which is the entire reason this function exists.
 */
const PRICE_SCALE = 10_000;

export function ceilToTick(price: number, tickSize: number): number {
  if (!(tickSize > 0)) throw new Error(`ceilToTick: invalid tickSize ${tickSize}`);
  const tickInt = Math.round(tickSize * PRICE_SCALE);
  if (tickInt === 0) {
    throw new Error(`ceilToTick: tickSize ${tickSize} below grid precision`);
  }
  const priceInt = Math.round(price * PRICE_SCALE);
  // See `pure/unwind-price.ts#ceilToTick` for the full rationale. Short
  // version: `0.28 + 0.01` evaluates to `0.29000000000000004` in IEEE-754,
  // and a naive `Math.ceil(. * 100)` lifts that to `30`, mis-pricing the
  // unwind SELL by an entire tick. Doing the math in integer 1/10000ths
  // means we round the input to the price grid up front and `% tick` is
  // exact afterwards.
  const remainder = ((priceInt % tickInt) + tickInt) % tickInt;
  const ceiledInt = remainder === 0 ? priceInt : priceInt + (tickInt - remainder);
  return ceiledInt / PRICE_SCALE;
}

/**
 * Max decimal places allowed in a SELL order's SIZE given the market's tick grid.
 *
 * Polymarket CLOB enforces two separate precision limits on signed order
 * amounts (discovered via a 400 response — error text:
 *   "invalid amounts, the sell orders maker amount supports a max accuracy of
 *    2 decimals, taker amount a max of 4 decimals"):
 *
 *   • SELL maker amount (= size tokens):       max 2 decimals
 *   • SELL taker amount (= price × size USDC): max 4 decimals
 *
 * The second constraint is the binding one on fine-grained tick markets.
 * If `price` already carries N decimals (N = -log10(tickSize)), then for
 * `price × size` to have ≤ 4 decimals, `size` must have ≤ (4 − N) decimals.
 * Combined with the 2-decimal maker limit:
 *
 *   maxSizeDecimals = min(2, 4 − priceDecimals)
 *
 *   tickSize 0.01   (price 2 dp) → size 2 dp
 *   tickSize 0.001  (price 3 dp) → size 1 dp
 *   tickSize 0.0001 (price 4 dp) → size 0 dp  (whole tokens only)
 *
 * Clamped to ≥ 0 so an exotic ultra-fine tick never returns a negative result.
 */
export function maxSellSizeDecimals(tickSize: number): number {
  if (!(tickSize > 0)) throw new Error(`maxSellSizeDecimals: invalid tickSize ${tickSize}`);
  const priceDecimals = Math.round(-Math.log10(tickSize));
  return Math.max(0, Math.min(2, 4 - priceDecimals));
}

/**
 * Round a dump size DOWN to the CLOB's maker-accuracy grid for the given
 * tick. Floor (never ceil) so we never try to sell more tokens than we
 * actually hold.
 *
 * The LP bot tracks `openPositions[tokenId].size` in floating point — partial
 * fills, weighted averaging, and accumulated fractional matches leave the
 * raw size with arbitrary sub-cent precision (e.g. 1338.6437294 ticks). The
 * exchange rejects such an order with HTTP 400 "invalid amounts"; calling
 * this before signing prevents that rejection. The residual (< 1 grid unit)
 * is carried forward in state and falls below `minOrderSize` within a few
 * fills, at which point the reducer drops the entry entirely.
 *
 * Uses an integer-math form to avoid the classic `Math.floor(1338.64 * 100)`
 * → `133863` trap caused by `1338.64 * 100 === 133863.99999999997` on some
 * floats. Rounding the scaled value first, then flooring a small epsilon
 * back, is numerically stable across the entire tick-size range we use.
 */
export function floorDumpSize(size: number, tickSize: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  const decimals = maxSellSizeDecimals(tickSize);
  const scale = Math.pow(10, decimals);
  // Scale up, round to kill FP noise within ~1e-9, then floor.
  const scaled = size * scale;
  const stable = Math.round(scaled * 1e9) / 1e9;
  return Math.floor(stable) / scale;
}

/**
 * Decide the price for a Phase-2 FAK SELL order.
 *
 *   if bestBid < floor: refuse (reason: slippage_exceeded)
 *   else dumpPrice = max(worstBid, floor)
 *
 * The caller computes `floor`:
 *   • Panic path:  fillPrice × (1 − stopLossThreshold − maxDumpSlippage)
 *   • Forced path: 0 (no refusal; sweep at any price)
 *
 * Refusal on the panic path means the stop-loss fired but the book is worse
 * than the operator's slippage tolerance; the engine waits for the next
 * tick, hoping the book recovers. If it doesn't, the pre-event forced
 * timeout eventually kicks in and drains the position regardless.
 *
 * @param bids      - Bid-side orderbook levels (highest → lowest).
 * @param floor     - Minimum acceptable clearing price. Pass 0 for forced exits.
 */
export function selectDumpPrice(
  bids: ReadonlyArray<OrderbookLevel>,
  floor: number,
): DumpPriceDecision {
  if (bids.length === 0) {
    return { proceed: false, reason: "empty_book", bestPrice: undefined };
  }

  // bids[0] = highest bid (best we can receive per token sold)
  // bids[last] = lowest bid (worst/deepest — the stub we want to avoid)
  const bestPrice = bids[0]!.price;
  const worstPrice = bids[bids.length - 1]!.price;

  // Panic refusal — when floor > 0 and even the bestBid is below it, the
  // book is worse than the caller's tolerance allows. Skip this tick.
  if (bestPrice < floor) {
    return { proceed: false, reason: "slippage_exceeded", bestPrice };
  }

  // Clamp dumpPrice to the floor. Bids below floor are left on the book.
  const dumpPrice = Math.max(worstPrice, floor);
  const floorClamped = worstPrice < floor;

  return { proceed: true, dumpPrice, bestPrice, worstPrice, floorClamped };
}
