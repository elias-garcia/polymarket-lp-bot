/**
 * Pure depth-shield functions.
 *
 * All functions are side-effect-free and operate on plain data — no bus, no
 * config singleton, no logging. This makes them trivially testable and
 * reusable across both the live order manager (WebSocket BookSide Map) and
 * the scanner pre-filter (flat CLOB snapshot array).
 */

// ─── Book Mirroring ──────────────────────────────────────────────────
//
// Polymarket's matching engine runs a single merged order book per market;
// calling `get_order_book(yesTokenId)` returns it expressed in YES prices,
// and `get_order_book(noTokenId)` returns the same liquidity mirrored into
// NO prices (NO_price = 1 − YES_price, bids ↔ asks swapped).
//
// We fetch the YES view only and derive the NO view locally. Running the
// same bid-side shield / depth / share-factor functions on the mirrored
// book gives us the correct NO-side result without any code duplication.

export type Level = { readonly price: number; readonly size: number };
export type Book = { readonly bids: ReadonlyArray<Level>; readonly asks: ReadonlyArray<Level> };
export type BookMap = {
  readonly bids: ReadonlyMap<number, number>;
  readonly asks: ReadonlyMap<number, number>;
};

/**
 * Mirror an array-form book (as returned by POST /book / scanner snapshots)
 * into its complementary view.
 *
 *   out.bids = old.asks, prices mapped through p → snap(1 − p), sorted descending
 *   out.asks = old.bids, prices mapped through p → snap(1 − p), sorted ascending
 *
 * Sizes are preserved — an ask of 100 tokens at 0.48 on YES becomes a bid of
 * 100 tokens at 0.52 on NO. The level count is preserved exactly (no merging
 * of zero-size levels; those are dropped upstream if present).
 *
 * The caller passes `tickSize` so we can `snapPrice` the mirrored values and
 * avoid float drift (1 − 0.48 computed in float is not exactly 0.52 at every
 * tick size).
 */
export function mirrorBook(book: Book, tickSize: number): Book {
  const newBids = book.asks
    .map((l) => ({ price: snapPrice(1 - l.price, tickSize), size: l.size }))
    .sort((a, b) => b.price - a.price);
  const newAsks = book.bids
    .map((l) => ({ price: snapPrice(1 - l.price, tickSize), size: l.size }))
    .sort((a, b) => a.price - b.price);
  return { bids: newBids, asks: newAsks };
}

/**
 * Mirror a Map-form book (as produced by the data-feed engine's live WS
 * cache) into its complementary view. Same semantics as `mirrorBook`; same
 * snap-to-tick. Kept separate so callers don't pay array⇄map conversion.
 */
export function mirrorBookMap(book: BookMap, tickSize: number): BookMap {
  const newBids = new Map<number, number>();
  const newAsks = new Map<number, number>();
  for (const [price, size] of book.asks) {
    newBids.set(snapPrice(1 - price, tickSize), size);
  }
  for (const [price, size] of book.bids) {
    newAsks.set(snapPrice(1 - price, tickSize), size);
  }
  return { bids: newBids, asks: newAsks };
}

// ─── Primitives ──────────────────────────────────────────────────────

/**
 * Snap a price to the nearest tick. Avoids float precision drift
 * (e.g. 0.17000000001 → 0.17 for a 0.01 tick).
 */
export function snapPrice(price: number, tickSize: number): number {
  const inv = Math.round(1 / tickSize);
  return Math.round(price * inv) / inv;
}

/**
 * Maximum number of ticks the bot can step back from best bid/ask and
 * still earn LP rewards.
 *
 *   maxTicksBack = floor((v − spread/2) / tick)
 *
 * where v = rewardsMaxSpread and spread = bestAsk − bestBid.
 * Returns 0 when there's no room — placing at best bid/ask is the only
 * option that stays within the rewards zone.
 */
export function rewardsBoundaryTicks(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
): number {
  // Work in integer tick-multiples to avoid float drift.
  // e.g. 0.71 - 0.70 = 0.01000...09 in float, but
  // round((0.71-0.70)/0.01) = 1 tick exactly.
  const inv = Math.round(1 / tickSize);
  const spreadTicks = Math.round((bestAsk - bestBid) * inv);
  const maxSpreadTicks = Math.floor(rewardsMaxSpread * inv);
  // slack in ticks = maxSpreadTicks - spreadTicks/2, but spreadTicks/2 may
  // not be integer. Use: slackTicks = floor(maxSpreadTicks - spreadTicks/2)
  // which equals floor((2·maxSpreadTicks - spreadTicks) / 2).
  const slackTicks2x = 2 * maxSpreadTicks - spreadTicks;
  if (slackTicks2x <= 0) return 0;
  return Math.floor(slackTicks2x / 2);
}

/**
 * Compute the USDC depth shield threshold for a given market.
 *
 *   shield = max(volume24h × multiplier, minUsdc)
 *
 * Scales protection with market activity: thin tennis markets (~$500/day)
 * get a light shield while thick NBA markets (~$12k/day) get proportionally
 * more. The rewards-zone boundary acts as a natural ceiling.
 */
export function computeShieldThreshold(
  volume24h: number,
  multiplier: number,
  minUsdc: number,
): number {
  return Math.max(volume24h * multiplier, minUsdc);
}

// ─── Generic Book Walker ─────────────────────────────────────────────

/**
 * Price-keyed depth lookup: given a snapped price, return the token count
 * at that level. Abstracts over the live WS Map and the scanner's flat array.
 */
export type DepthLookup = (snappedPrice: number) => number;

/**
 * Build a DepthLookup from a Map<price, tokens> (live WS book).
 */
export function lookupFromMap(map: ReadonlyMap<number, number>, tickSize: number): DepthLookup {
  return (price: number) => map.get(snapPrice(price, tickSize)) ?? 0;
}

/**
 * Build a DepthLookup from a flat array of {price, size} levels (CLOB snapshot).
 */
export function lookupFromArray(
  levels: ReadonlyArray<{ price: number; size: number }>,
  tickSize: number,
): DepthLookup {
  const map = new Map<number, number>();
  for (const lvl of levels) {
    const snapped = snapPrice(lvl.price, tickSize);
    map.set(snapped, (map.get(snapped) ?? 0) + lvl.size);
  }
  return (price: number) => map.get(snapPrice(price, tickSize)) ?? 0;
}

// ─── Shield Walk Result ──────────────────────────────────────────────

export type ShieldWalkResult =
  | { satisfied: true; price: number; cumulativeUsdc: number }
  | { satisfied: false; cumulativeUsdc: number };

/**
 * The side of the order book we're walking. "bid" steps downward from
 * bestBid (BUY placement — depth behind our bid); "ask" steps upward from
 * bestAsk (SELL placement — depth behind our ask). The math is identical
 * on both sides — only the step direction and starting price differ.
 */
export type BookSide = "bid" | "ask";

/**
 * Walk one side of the book from `bestBid`/`bestAsk` outward within the
 * rewards zone, accumulating USDC (tokens × price) at each level. Returns
 * the price where the shield threshold is met, or `satisfied: false` if it
 * can't be met within the zone.
 *
 * Includes size at the target level — those tokens arrived before ours in
 * FIFO order and shield us just as well as better-priced orders.
 *
 * Parameterised by `side`:
 *   • "bid" — start at bestBid, step -tick per iteration (deeper into the
 *     bid stack, closer to 0).
 *   • "ask" — start at bestAsk, step +tick per iteration (deeper into the
 *     ask stack, closer to 1).
 */
export function walkSideForShield(
  side: BookSide,
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): ShieldWalkResult {
  const maxTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);
  const startPrice = side === "bid" ? bestBid : bestAsk;
  const stepDirection = side === "bid" ? -1 : +1;

  let price = startPrice;
  let cumulativeUsdc = 0;

  for (let i = 0; i <= maxTicks; i++) {
    const snapped = snapPrice(price, tickSize);
    const tokens = lookup(snapped);
    cumulativeUsdc += tokens * price;
    if (cumulativeUsdc >= shieldUsdc) {
      return { satisfied: true, price: snapped, cumulativeUsdc };
    }
    if (i < maxTicks) price = snapPrice(price + stepDirection * tickSize, tickSize);
  }

  return { satisfied: false, cumulativeUsdc };
}

/**
 * Back-compat alias — walk the bid side. Prefer `walkSideForShield("bid", ...)`.
 */
export function walkBidsForShield(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): ShieldWalkResult {
  return walkSideForShield("bid", bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
}

/**
 * Back-compat alias for the unwind engine — walks asks and always returns
 * a price (falls back to the deepest reachable level when the shield can't
 * be fully satisfied). Prefer `walkSideForShield("ask", ...)` which carries
 * the `satisfied` discriminator explicitly.
 */
export function walkAsksForShield(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): { price: number; cumulativeUsdc: number } {
  const result = walkSideForShield("ask", bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
  if (result.satisfied) return { price: result.price, cumulativeUsdc: result.cumulativeUsdc };
  // Deepest reachable level within the zone — bestAsk + maxTicks × tick.
  const maxTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);
  const deepest = snapPrice(bestAsk + maxTicks * tickSize, tickSize);
  return { price: deepest, cumulativeUsdc: result.cumulativeUsdc };
}

// ─── High-Level Placement Functions ──────────────────────────────────

/**
 * Compute the depth-shielded BUY placement price.
 *
 * Returns the price at which to place a BUY order such that at least
 * `shieldUsdc` of USDC is queued ahead, capped by `spreadBidPrice`
 * (the tick-offset floor). Returns null if the shield can't be satisfied
 * within the rewards zone — the caller should skip the order.
 */
export function shieldedBidPrice(
  spreadBidPrice: number,
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): number | null {
  // Guard 1 — uninitialized book: the WebSocket snapshot hasn't arrived yet.
  // bestBid=0 or bestAsk=0 is the default state before any data is received.
  // Skip the inversion check entirely and return the last computed spread price;
  // PostOnly guarantees we cannot accidentally fill as a taker even if stale.
  if (bestBid <= 0 || bestAsk <= 0) return spreadBidPrice;

  // Guard 2 — inverted book: bestBid has crossed above bestAsk (stale snapshot
  // or a large taker just swept through). Any BUY at bestBid would immediately
  // cross the spread and fill as a taker rather than rest as a maker.
  // Return null so the caller skips this tick — even when the shield is disabled.
  if (bestBid >= bestAsk) return null;

  if (shieldUsdc <= 0) return spreadBidPrice;

  const result = walkBidsForShield(
    bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup,
  );

  if (result.satisfied) {
    // Never place closer to mid than the offset floor
    return Math.min(result.price, spreadBidPrice);
  }

  return null;
}

/**
 * Compute the depth-shielded SELL placement price.
 *
 * Walks asks upward within the rewards zone. Unlike the BUY side, the
 * SELL side always returns a price (never null) — it uses the deepest
 * reachable level if the shield can't be fully satisfied.
 */
export function shieldedAskPrice(
  spreadAskPrice: number,
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): number {
  if (shieldUsdc <= 0) return spreadAskPrice;

  const result = walkAsksForShield(
    bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup,
  );

  // Never closer to mid than the spread floor
  return Math.max(result.price, spreadAskPrice);
}

/**
 * USDC liquidity queued **strictly ahead of our resting BUY order** in FIFO
 * fill priority.
 *
 *   queueAhead = Σ (size × price) for every bid level at price ≥ ourPrice
 *                in the stripped book (bot's own order already removed).
 *
 * Orders at prices above `ourPrice` are filled before ours (better price).
 * Orders at `ourPrice` itself arrived before ours in FIFO order (our order
 * was stripped from the book before this call). Orders below `ourPrice` are
 * filled after ours — they are NOT counted.
 *
 * This is distinct from the old `walkBidsForShield`-based approach which
 * accumulated depth downward until the shield threshold was met and could
 * include depth below our placement price when the shield was thin, inflating
 * the reported figure.
 *
 * `tickSize` is used to iterate from `bestBid` to `ourPrice` in discrete
 * steps so floating-point equality is never relied upon.
 */
export function computeQueueAheadUsdc(
  bestBid: number,
  ourPrice: number,
  tickSize: number,
  lookup: DepthLookup,
): number {
  if (bestBid < ourPrice) {
    // Best bid is below our order — nothing is ahead of us.
    return 0;
  }

  let price = bestBid;
  let cumulativeUsdc = 0;

  // Walk from bestBid down to ourPrice (inclusive). Stop as soon as we go
  // below ourPrice so we never count depth that would be filled after us.
  while (true) {
    const snapped = snapPrice(price, tickSize);
    const tokens = lookup(snapped);
    cumulativeUsdc += tokens * snapped;

    if (snapped <= ourPrice) break;
    price = snapPrice(price - tickSize, tickSize);
    if (price < ourPrice) break;
  }

  return cumulativeUsdc;
}

/**
 * Scanner pre-filter: can a depth shield on `side` be satisfied within
 * the rewards zone? Thin wrapper around `walkSideForShield` that returns
 * a boolean. Use `side="bid"` for BUY placements (YES BUY or mirrored-NO
 * BUY — in both cases we're a resting bid on a merged book view) and
 * `side="ask"` for SELL placements.
 */
export function canSatisfyShield(
  side: BookSide,
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): boolean {
  if (shieldUsdc <= 0) return true;
  const result = walkSideForShield(side, bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
  return result.satisfied;
}

/**
 * Back-compat alias — prefer `canSatisfyShield("bid", ...)`.
 */
export function canSatisfyBidShield(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): boolean {
  return canSatisfyShield("bid", bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
}

// ─── Q / Q_min helpers ───────────────────────────────────────────────

/**
 * Our LP Q contribution on one bid-oriented view of the merged book.
 *
 *   q = rewardScoreWeight(v, |midpoint − placementPrice|) × (capital / placementPrice)
 *
 * "Bid-oriented" means the caller passes levels that are sorted descending
 * by price, with `bestBid` at `levels[0]`. For YES BUYs, pass the YES book's
 * bids and the original bestBid/bestAsk. For NO BUYs, pass the *mirrored*
 * book's bids (= YES asks flipped via p → 1−p) and the NO-space best prices
 * (noBestBid = 1 − yesBestAsk). The same math handles both cases.
 */
export type QContribution = Readonly<{
  /** Reward-weighted Q = weight × tokens */
  q: number;
  /** Shielded placement price in the side's native price space */
  placementPrice: number;
  /** Token count we would place at that price */
  tokens: number;
}>;

export function computeOurSideQ(
  bids: ReadonlyArray<Level>,
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  capitalUsdc: number,
): QContribution {
  if (bids.length === 0 || capitalUsdc <= 0 || rewardsMaxSpread <= 0) {
    return { q: 0, placementPrice: 0, tokens: 0 };
  }
  const v = rewardsMaxSpread;
  const midpoint = (bestBid + bestAsk) / 2;
  const lookup = lookupFromArray(bids, tickSize);

  // Simulate the depth shield walk to find where our order actually lands.
  // Using bestBid directly would be wrong: a 2¢ spread in a 2.5¢ zone
  // gives score weight 0.36 at bestBid but only 0.04 one tick back — a 9×
  // error that would badly overstate our market share.
  const placementPrice =
    shieldedBidPrice(bestBid, bestBid, bestAsk, tickSize, v, shieldUsdc, lookup)
    ?? bestBid; // null = shield unsatisfied; caller's responsibility to pre-check

  const s = midpoint - placementPrice;
  const weight = rewardScoreWeight(v, s);
  const tokens = capitalUsdc / placementPrice;
  return { q: weight * tokens, placementPrice, tokens };
}

/**
 * Sum existing-LP Q contribution over all levels inside the rewards zone
 * on one side of the book.
 *
 *   Q_side = Σ rewardScoreWeight(v, s_p) × size_p   for each level p in zone
 *
 * The `side` parameter controls how distance from midpoint is computed:
 *   • "bid" — s = midpoint − price (levels below mid, sorted descending).
 *   • "ask" — s = price − midpoint (levels above mid, sorted ascending).
 *
 * Iteration short-circuits when `s ≥ v` because the caller's levels are
 * sorted — once we cross the zone boundary on the walk, all subsequent
 * levels are also outside the zone.
 */
export function computeExistingSideQ(
  side: BookSide,
  levels: ReadonlyArray<Level>,
  midpoint: number,
  rewardsMaxSpread: number,
): number {
  if (rewardsMaxSpread <= 0) return 0;
  const v = rewardsMaxSpread;
  let Q = 0;
  for (const lvl of levels) {
    const s = side === "bid" ? midpoint - lvl.price : lvl.price - midpoint;
    if (s < 0) continue; // skip anomalies (bid above mid / ask below mid)
    if (s >= v) break;   // outside rewards zone
    Q += rewardScoreWeight(v, s) * lvl.size;
  }
  return Q;
}

/**
 * Polymarket's per-LP Q_min formula with single-sided penalty constant c=3.
 *
 *   Q_min = max( min(Q_one, Q_two),  max(Q_one, Q_two) / c )
 *
 * - Balanced two-sided (Q_one ≈ Q_two): Q_min = Q_one = Q_two.
 * - One-sided (e.g. Q_two = 0):          Q_min = Q_one / c = Q_one / 3.
 *
 * Applied to individual LPs to score their reward share, and (as an
 * aggregate approximation) to the pool of other LPs to estimate our
 * dilution denominator. See computeMarketShareFactor for the aggregate
 * approximation rationale.
 */
export const SINGLE_SIDED_PENALTY = 3;

export function qMin(q1: number, q2: number, c: number = SINGLE_SIDED_PENALTY): number {
  return Math.max(Math.min(q1, q2), Math.max(q1, q2) / c);
}

// ─── Rewards Scoring ─────────────────────────────────────────────────

/**
 * Polymarket LP reward score weight for a single order.
 *
 *   weight = ((v − s) / v)²
 *
 * where:
 *   v = rewardsMaxSpread in price units (e.g. 0.025 for a 2.5% zone)
 *   s = distance from midpoint to our order price (always ≥ 0)
 *
 * Returns 0 when s ≥ v (order is outside the rewards zone).
 * Returns 1 when s = 0 (order placed exactly at midpoint — theoretical max).
 *
 * This is the per-unit scoring factor from the Polymarket rewards spec:
 *   Q_i = weight_i × size_i
 * Summing Q_i over all LPs gives the total pool weight each epoch.
 */
export function rewardScoreWeight(v: number, s: number): number {
  if (v <= 0 || s >= v) return 0;
  return Math.pow((v - s) / v, 2);
}

/**
 * Sum USDC depth within the rewards zone on the BID side of the book.
 *
 * Walks from bestBid downward, stopping at the rewards boundary
 * (bestBid − boundaryTicks × tickSize). This matches exactly what the
 * depth shield walk evaluates, so the displayed metric is consistent
 * with the filter.
 *
 * Markets with a huge spread (e.g. best bid 6¢, best ask 72¢) will
 * correctly show $0 zone depth because rewardsBoundaryTicks collapses
 * to 0 and no bids sit within the actual rewards zone.
 */
export function computeZoneBidDepthUsdc(
  bids: ReadonlyArray<{ price: number; size: number }>,
  asks: ReadonlyArray<{ price: number; size: number }>,
  rewardsMaxSpread: number,
  tickSize: number,
): number {
  if (bids.length === 0) return 0;
  const bestBid = bids[0]!.price;
  const bestAsk = asks.length > 0 ? asks[0]!.price : bestBid + tickSize;
  const boundaryTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);
  const boundaryPrice = snapPrice(bestBid - boundaryTicks * tickSize, tickSize);

  let total = 0;
  for (const lvl of bids) {
    if (lvl.price < boundaryPrice) break;
    total += lvl.size * lvl.price;
  }
  return total;
}

/**
 * Sum USDC depth within the rewards zone on the ASK side of the book.
 *
 * Mirrors the same logic as computeZoneBidDepthUsdc, walking from
 * bestAsk upward to the rewards boundary.
 */
export function computeZoneAskDepthUsdc(
  asks: ReadonlyArray<{ price: number; size: number }>,
  bids: ReadonlyArray<{ price: number; size: number }>,
  rewardsMaxSpread: number,
  tickSize: number,
): number {
  if (asks.length === 0) return 0;
  const bestAsk = asks[0]!.price;
  const bestBid = bids.length > 0 ? bids[0]!.price : bestAsk - tickSize;
  const boundaryTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);
  const boundaryPrice = snapPrice(bestAsk + boundaryTicks * tickSize, tickSize);

  let total = 0;
  for (const lvl of asks) {
    if (lvl.price > boundaryPrice) break;
    total += lvl.size * lvl.price;
  }
  return total;
}

/**
 * Estimate our fraction of the LP reward pool for a market.
 *
 * Uses the Polymarket S(v,s) scoring formula to compute the Q-weighted
 * share we would earn given our capital, accounting for the actual
 * depth-shielded placement price (not just best bid).
 *
 * NOTE ON BOOK DATA: Polymarket's order book API (`POST /books`) returns a
 * MERGED order book that already combines YES and NO token orders into a single
 * unified view. Fetching the NO token book separately would return the
 * complementary mirror of the same data — double-counting every level. We
 * correctly use only the merged YES book.
 *
 * DENOMINATOR — aggregate Q_min approximation:
 *
 * Polymarket's per-LP reward formula is:
 *   Q_min_j = max(min(Q_one_j, Q_two_j), max(Q_one_j, Q_two_j) / 3)
 *
 * One-sided LPs (bid-only or ask-only) earn only 1/3 of their nominal Q.
 * Applied to aggregate sums (assuming a uniform Q_two/Q_one ratio across LPs):
 *
 *   pool_Q = max(min(bid_Q, ask_Q), max(bid_Q, ask_Q) / 3)
 *
 * Balanced book (bid_Q ≈ ask_Q): existing LPs are two-sided → pool_Q = bid_Q.
 * Imbalanced book (bid_Q >> ask_Q): existing LPs are one-sided → pool_Q = bid_Q / 3.
 * A fresh two-sided entrant in a one-sided market earns 3× more per token than
 * existing one-sided LPs — hence Galarneau's 41% LP-portal share even with
 * only 4117-token bid depth visible.
 *
 *   our_Q        = rewardScoreWeight(v, s_our) × (capitalUsdc / placementPrice)
 *   bidExistingQ = Σ bid levels in zone: rewardScoreWeight(v, s_p) × size
 *   askExistingQ = Σ ask levels in zone: rewardScoreWeight(v, s_p) × size
 *   pool_Q       = max(min(bid_Q, ask_Q), max(bid_Q, ask_Q) / 3)
 *   share        = our_Q / (pool_Q + our_Q)   [fresh entrant]
 *                = our_Q / pool_Q              [order already in book]
 *
 * The shielded price rather than bestBid is critical: in a 2.5¢ zone with a
 * 2¢ spread, placing at bestBid gives weight 0.36 but placing 1 tick back
 * gives weight 0.04 — a 9× error that would badly overstate share.
 *
 * Returns:
 *   - A number in [0, 1] representing our estimated reward share.
 *   - 1   when the book is absent (no dilution data; caller's responsibility).
 *   - 0   when our order scores zero (placement outside the zone).
 *
 * @param bids              Bid levels sorted descending by price (CLOB merged snapshot).
 * @param asks              Ask levels sorted ascending by price (CLOB merged snapshot).
 * @param liveBestBid       Best bid price from the live CLOB book.
 * @param liveBestAsk       Best ask price from the live CLOB book.
 * @param tickSize          Market tick size (e.g. 0.01).
 * @param rewardsMaxSpread  Rewards zone half-width in price units (e.g. 0.025).
 * @param shieldUsdcYes     Depth shield threshold for the YES BUY leg, in USDC.
 *   Sized off `bidVol12h × multiplier`. Drives the YES leg's `shieldedBidPrice`
 *   placement walk, exactly matching what the order-manager will quote.
 * @param shieldUsdcNo      Depth shield threshold for the NO BUY leg, in
 *   NO-side USDC. Sized off `askVol12h × multiplier`. Drives the NO leg's
 *   walk on the mirrored book. Must be passed independently because the same
 *   physical level produces very different USDC values in YES vs NO price
 *   space (3,100 tokens × $0.87 = $2,697 YES vs × $0.13 = $403 NO) — sharing
 *   one shield across both legs would diverge from the runtime placement
 *   on every asymmetric market.
 * @param yesCapitalUsdc    Capital allocated to the YES BUY leg in USDC.
 * @param noCapitalUsdc     Capital allocated to the NO BUY leg in USDC.
 * @param orderAlreadyInBook
 *   Pass `true` when this market is already active and our order is already
 *   present in the `bids` snapshot. In that case `bidExistingQ` already contains
 *   our contribution, so the correct denominator is just `total_Q` — adding
 *   `ourQ` again would double-count us and understate our share.
 *   Pass `false` (default) for markets where we have not yet placed an order;
 *   `ourQ` is then added to the denominator as a fresh entrant.
 */
/**
 * Per-leg breakdown of the market-share computation. The composite
 * `marketShareFactor` is what actually drives the reward (it accounts for
 * the Q_min two-sided crediting formula), but the per-leg
 * `yesShareFactor` / `noShareFactor` are useful for the dashboard so the
 * operator can see WHICH leg is the bottleneck without having to read
 * the raw Q values.
 *
 * Definitions:
 *   • `yesShareFactor = ourYesQ / (bidPoolOther + ourYesQ)` — fraction of
 *     YES-side bid-leg Q this LP contributes (ignoring the Q_min penalty).
 *   • `noShareFactor` — same for the NO leg.
 *   • `marketShareFactor = ourQMin / (poolQMin + ourQMin)` — the actual
 *     reward fraction; always ≤ min(yesShareFactor, noShareFactor) when
 *     both legs are positive (Q_min is the limiter).
 *
 * Ranges: all three values ∈ [0, 1]. A market with no bids returns 1 for
 * all three (degenerate empty-book case where any liquidity wins).
 */
export type MarketShareBreakdown = Readonly<{
  marketShareFactor: number;
  yesShareFactor: number;
  noShareFactor: number;
  /** Our raw YES-leg Q contribution (in midpoint-distance × USDC units). */
  ourYesQ: number;
  /** Our raw NO-leg Q contribution. */
  ourNoQ: number;
}>;

/**
 * Compute the per-market reward share factor along with the per-leg
 * breakdown. `computeMarketShareFactor` is a thin wrapper that returns
 * just the composite — kept for backwards compatibility with existing
 * callers that don't need the breakdown.
 */
export function computeMarketShareBreakdown(
  bids: ReadonlyArray<{ price: number; size: number }>,
  asks: ReadonlyArray<{ price: number; size: number }>,
  liveBestBid: number,
  liveBestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdcYes: number,
  shieldUsdcNo: number,
  yesCapitalUsdc: number,
  noCapitalUsdc: number,
  orderAlreadyInBook = false,
): MarketShareBreakdown {
  if (bids.length === 0) {
    return { marketShareFactor: 1, yesShareFactor: 1, noShareFactor: 1, ourYesQ: 0, ourNoQ: 0 };
  }
  const v = rewardsMaxSpread;
  if (v <= 0) {
    return { marketShareFactor: 1, yesShareFactor: 1, noShareFactor: 1, ourYesQ: 0, ourNoQ: 0 };
  }

  const midpoint = (liveBestBid + liveBestAsk) / 2;

  // ── Our two-sided contribution ─────────────────────────────────────
  //
  // BUY YES lands on the YES bid side; BUY NO lands on the YES ask side
  // via the complement (NO bid at p ≡ YES ask at 1−p). Run the same
  // bid-side Q computation on the mirrored book for the NO side, with
  // each leg's own shield so the simulated placement matches the runtime.
  const ourYesQ = computeOurSideQ(
    bids, liveBestBid, liveBestAsk, tickSize, v, shieldUsdcYes, yesCapitalUsdc,
  );
  const noBook = mirrorBook({ bids, asks }, tickSize);
  const noBestBid = snapPrice(1 - liveBestAsk, tickSize);
  const noBestAsk = snapPrice(1 - liveBestBid, tickSize);
  const ourNoQ = computeOurSideQ(
    noBook.bids, noBestBid, noBestAsk, tickSize, v, shieldUsdcNo, noCapitalUsdc,
  );

  // Our Q_min under the Polymarket LP formula. A balanced two-sided entry
  // returns the full min(Q_bid, Q_ask); a one-sided entry is penalised by
  // the single-sided factor (1/3).
  const ourQMin = qMin(ourYesQ.q, ourNoQ.q);

  // ── Pool Q from existing LPs (aggregate approximation) ─────────────
  //
  // Per-LP: Q_min_j = max(min(Q_one_j, Q_two_j), max(Q_one_j, Q_two_j) / 3)
  //
  // We approximate the aggregate pool using the same formula applied to
  // the summed per-side Q (equivalent when all LPs share the same
  // Q_two/Q_one ratio — a necessary approximation since we can't see
  // per-LP orders). In practice:
  //   • Balanced book (bid_Q ≈ ask_Q) → other LPs are two-sided → pool = bid_Q
  //   • Imbalanced book (bid_Q >> ask_Q) → other LPs are one-sided → pool = bid_Q / 3
  //
  // When `orderAlreadyInBook=true`, our BUY YES is counted inside
  // `bidExistingQ` and our BUY NO (as a YES ask via complement) is counted
  // inside `askExistingQ`. We subtract our contributions so `poolQOther`
  // reflects only the competition; then `+ ourQMin` below adds us back
  // under the correct two-sided crediting formula.
  const bidExistingQ = computeExistingSideQ("bid", bids, midpoint, v);
  const askExistingQ = computeExistingSideQ("ask", asks, midpoint, v);

  const bidExistingQOther = orderAlreadyInBook
    ? Math.max(0, bidExistingQ - ourYesQ.q)
    : bidExistingQ;
  const askExistingQOther = orderAlreadyInBook
    ? Math.max(0, askExistingQ - ourNoQ.q)
    : askExistingQ;

  // Per-leg shares — what we'd capture on each side IGNORING the Q_min
  // two-sided crediting penalty. Useful for the dashboard to surface
  // "YES leg captures 8%, NO leg captures 2%" so operators can see which
  // side is dragging the composite share down.
  const yesShareFactor = bidExistingQOther + ourYesQ.q > 0
    ? ourYesQ.q / (bidExistingQOther + ourYesQ.q)
    : 0;
  const noShareFactor = askExistingQOther + ourNoQ.q > 0
    ? ourNoQ.q / (askExistingQOther + ourNoQ.q)
    : 0;

  // Composite share — the actual reward fraction. ourQMin captures the
  // Q_min two-sided crediting formula; one-sided entries get the 1/3
  // penalty applied inside qMin() itself.
  const poolQOther = qMin(bidExistingQOther, askExistingQOther);
  const marketShareFactor = ourQMin <= 0
    ? 0
    : ourQMin / (poolQOther + ourQMin);

  return {
    marketShareFactor,
    yesShareFactor,
    noShareFactor,
    ourYesQ: ourYesQ.q,
    ourNoQ: ourNoQ.q,
  };
}

/**
 * Backwards-compatible wrapper around `computeMarketShareBreakdown` that
 * returns only the composite share factor. Use the breakdown variant when
 * the per-leg shares are needed for dashboard surfacing.
 */
export function computeMarketShareFactor(
  bids: ReadonlyArray<{ price: number; size: number }>,
  asks: ReadonlyArray<{ price: number; size: number }>,
  liveBestBid: number,
  liveBestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdcYes: number,
  shieldUsdcNo: number,
  yesCapitalUsdc: number,
  noCapitalUsdc: number,
  orderAlreadyInBook = false,
): number {
  return computeMarketShareBreakdown(
    bids, asks, liveBestBid, liveBestAsk, tickSize, rewardsMaxSpread,
    shieldUsdcYes, shieldUsdcNo, yesCapitalUsdc, noCapitalUsdc, orderAlreadyInBook,
  ).marketShareFactor;
}
