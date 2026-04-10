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
  const maxSpreadTicks = Math.round(rewardsMaxSpread * inv);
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
