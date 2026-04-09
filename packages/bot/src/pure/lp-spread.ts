/**
 * LP Spread — pure utility functions.
 *
 * The bot uses a book-anchored strategy: orders are placed AT the current
 * best bid/ask (ticksBehind = 0 pre-game, 3 in live mode). The resulting
 * s/v ratio is whatever the market's current spread produces:
 *
 *   s = (bestAsk - bestBid) / 2   (half the book spread)
 *   v = rewardsMaxSpread           (from rewards API, in price units)
 *
 * Scoring recap (Polymarket docs):
 *   S(v, s) = ((v - s) / v)^2 × b
 *
 * Where b is the in-game multiplier (outside our control). We maximise
 * (v - s)/v by being as tight as possible, bounded by fill risk.
 */

/**
 * Check if a market midpoint is in the safe quoting range [0.10, 0.90].
 * Outside this range, Polymarket requires two-sided liquidity and extreme
 * midpoints create asymmetric payoff risk.
 */
export function isMidpointSafeToQuote(midpoint: number): boolean {
  return midpoint >= 0.10 && midpoint <= 0.90;
}
