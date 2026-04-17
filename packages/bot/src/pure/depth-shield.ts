/**
 * Pure depth-shield functions.
 *
 * All functions are side-effect-free and operate on plain data — no bus, no
 * config singleton, no logging. This makes them trivially testable and
 * reusable across both the live order manager (WebSocket BookSide Map) and
 * the scanner pre-filter (flat CLOB snapshot array).
 */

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
 * Walk bid levels from `bestBid` downward within the rewards zone,
 * accumulating USDC (tokens × price) at each level. Returns the price
 * where the shield threshold is met, or `satisfied: false` if it can't
 * be met within the zone.
 *
 * Includes size at the target level — those tokens arrived before ours
 * in FIFO order and shield us just as well as better-priced orders.
 */
export function walkBidsForShield(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): ShieldWalkResult {
  const maxTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);

  let price = bestBid;
  let cumulativeUsdc = 0;

  for (let i = 0; i <= maxTicks; i++) {
    const snapped = snapPrice(price, tickSize);
    const tokens = lookup(snapped);
    cumulativeUsdc += tokens * price;
    if (cumulativeUsdc >= shieldUsdc) {
      return { satisfied: true, price: snapped, cumulativeUsdc };
    }
    if (i < maxTicks) price = snapPrice(price - tickSize, tickSize);
  }

  return { satisfied: false, cumulativeUsdc };
}

/**
 * Walk ask levels from `bestAsk` upward within the rewards zone,
 * accumulating USDC. Returns the price where the shield threshold is
 * met, or the deepest price within the zone if it can't be fully met.
 */
export function walkAsksForShield(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): { price: number; cumulativeUsdc: number } {
  const maxTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);

  let price = bestAsk;
  let cumulativeUsdc = 0;

  for (let i = 0; i <= maxTicks; i++) {
    const snapped = snapPrice(price, tickSize);
    const tokens = lookup(snapped);
    cumulativeUsdc += tokens * price;
    if (cumulativeUsdc >= shieldUsdc) {
      return { price: snapped, cumulativeUsdc };
    }
    if (i < maxTicks) price = snapPrice(price + tickSize, tickSize);
  }

  return { price: snapPrice(price, tickSize), cumulativeUsdc };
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
 * Scanner pre-filter: can the BUY-side depth shield be satisfied within
 * the rewards zone? Thin wrapper around `walkBidsForShield` that returns
 * a boolean.
 */
export function canSatisfyBidShield(
  bestBid: number,
  bestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  lookup: DepthLookup,
): boolean {
  if (shieldUsdc <= 0) return true;
  const result = walkBidsForShield(
    bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup,
  );
  return result.satisfied;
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
 * @param shieldUsdc        Depth shield threshold in USDC.
 * @param capitalUsdc       Our capital allocated to this market in USDC.
 * @param orderAlreadyInBook
 *   Pass `true` when this market is already active and our order is already
 *   present in the `bids` snapshot. In that case `bidExistingQ` already contains
 *   our contribution, so the correct denominator is just `total_Q` — adding
 *   `ourQ` again would double-count us and understate our share.
 *   Pass `false` (default) for markets where we have not yet placed an order;
 *   `ourQ` is then added to the denominator as a fresh entrant.
 */
export function computeMarketShareFactor(
  bids: ReadonlyArray<{ price: number; size: number }>,
  asks: ReadonlyArray<{ price: number; size: number }>,
  liveBestBid: number,
  liveBestAsk: number,
  tickSize: number,
  rewardsMaxSpread: number,
  shieldUsdc: number,
  capitalUsdc: number,
  orderAlreadyInBook = false,
): number {
  if (bids.length === 0) return 1;
  const v = rewardsMaxSpread;
  if (v <= 0) return 1;

  const midpoint = (liveBestBid + liveBestAsk) / 2;
  const lookup = lookupFromArray(bids, tickSize);

  // Simulate the depth shield walk to find where our order actually lands.
  // Using liveBestBid directly would be wrong: a 2¢ spread in a 2.5¢ zone
  // gives score weight 0.36 at bestBid but only 0.04 one tick back — a 9×
  // error that would badly overstate our market share.
  const placementPrice =
    shieldedBidPrice(liveBestBid, liveBestBid, liveBestAsk, tickSize, v, shieldUsdc, lookup)
    ?? liveBestBid; // null = shield unsatisfied; canSatisfyBidShield guard catches this

  const s_our = midpoint - placementPrice;
  const ourWeight = rewardScoreWeight(v, s_our);
  const ourQ = ourWeight * (capitalUsdc / placementPrice);

  // Sum existing LP Q over all BID levels inside the rewards zone.
  // Bids are sorted descending by price, so s_p grows as we iterate;
  // break as soon as we reach the zone boundary (s_p >= v).
  let bidExistingQ = 0;
  for (const lvl of bids) {
    const s_p = midpoint - lvl.price;
    if (s_p < 0) continue; // bid above midpoint — unexpected, skip
    if (s_p >= v) break;   // outside rewards zone
    bidExistingQ += rewardScoreWeight(v, s_p) * lvl.size;
  }

  // Sum existing LP Q over all YES ASK levels inside the rewards zone.
  // Asks are sorted ascending by price, so s_p grows as we iterate;
  // break as soon as we reach the zone boundary (s_p >= v).
  let askExistingQ = 0;
  for (const lvl of asks) {
    const s_p = lvl.price - midpoint;
    if (s_p < 0) continue; // ask below midpoint — unexpected, skip
    if (s_p >= v) break;   // outside rewards zone
    askExistingQ += rewardScoreWeight(v, s_p) * lvl.size;
  }

  // Apply the Polymarket Q_min formula to the aggregate book.
  //
  // Per-LP: Q_min_j = max(min(Q_one_j, Q_two_j), max(Q_one_j, Q_two_j) / c)
  //   where c = 3 (single-sided penalty constant).
  //
  // Applied to aggregate sums (equivalent when all LPs share the same
  // Q_two/Q_one ratio, a necessary approximation without per-LP data):
  //
  //   pool_Q ≈ max(min(bidExistingQ, askExistingQ), max(bidExistingQ, askExistingQ) / 3)
  //
  // Why this matters:
  //   • Balanced book (bid_Q ≈ ask_Q) → existing LPs are two-sided → pool_Q = bid_Q
  //   • Imbalanced book (bid_Q >> ask_Q) → existing LPs are one-sided → pool_Q = bid_Q / 3
  //
  // Example — Galarneau (bid_Q=1602, ask_Q=43):
  //   Old formula (bid+ask): pool = 1645 → share = 23%  (badly wrong)
  //   Q_min formula:         pool = 534  → share = 48%  (correct: > 41% Polymarket min)
  //   Polymarket LP portal shows 41% for their 1000-share minimum; we deploy more capital
  //   so our share is proportionally higher. ✓
  if (ourQ <= 0) return 0;

  // Unified denominator: compute the Q_min-adjusted pool of *other* LPs and
  // add our own Q as a two-sided entrant.
  //
  // When `orderAlreadyInBook=true`, our order is counted inside `bidExistingQ`
  // (the book snapshot includes it). Subtract it first so `bidExistingQ_other`
  // reflects only the competition. Then the Q_min penalty is applied to the
  // other-LP aggregate just like the FRESH case, and `+ ourQ` adds us back.
  //
  // This keeps FRESH and ACTIVE algebraically consistent:
  //   share = ourQ / (pool_Q_other + ourQ)
  //
  // PRIOR BUG: the ACTIVE branch used `max(bidExistingQ, askExistingQ)` as the
  // denominator, skipping the 1/3 single-sided penalty. That penalty only
  // "cancels between numerator and denominator" when bid_Q ≈ ask_Q (balanced
  // book). On one-sided books — typical of LP-reward sports / politics markets
  // — the ACTIVE denominator ran ~3× larger than FRESH, so a market's
  // composite score collapsed ~65–70% the instant it was activated. The
  // scanner then dropped it from the top-N on the next scan, the order was
  // cancelled, the market re-qualified under the FRESH branch, and the loop
  // repeated every few minutes (observed live as the 10→6→10 slot flapping).
  const SINGLE_SIDED_PENALTY = 3;
  const bidExistingQOther = orderAlreadyInBook
    ? Math.max(0, bidExistingQ - ourQ)
    : bidExistingQ;
  const poolQOther = Math.max(
    Math.min(bidExistingQOther, askExistingQ),
    Math.max(bidExistingQOther, askExistingQ) / SINGLE_SIDED_PENALTY,
  );

  return ourQ / (poolQOther + ourQ);
}
