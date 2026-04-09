/**
 * Calculate volume-weighted average price (VWAP).
 *
 * Used to track average entry cost for YES and NO positions.
 * When oldQty + newQty is 0, returns 0 to avoid division by zero.
 */
export function calcVwap(
  oldAvg: number,
  oldQty: number,
  newPrice: number,
  newQty: number,
): number {
  const totalQty = oldQty + newQty;
  if (totalQty === 0) {
    return 0;
  }
  return (oldAvg * oldQty + newPrice * newQty) / totalQty;
}

/**
 * Calculate unrealized P&L for a market position.
 *
 * YES tokens are worth `midpoint` each.
 * NO tokens are worth `1 - midpoint` each.
 * Unrealized = (value at midpoint) - (cost basis).
 */
export function calcUnrealizedPnl(
  market: Readonly<{
    yesBalance: number;
    noBalance: number;
    avgYesCost: number;
    avgNoCost: number;
  }>,
  midpoint: number,
): number {
  const yesValue = market.yesBalance * midpoint;
  const noValue = market.noBalance * (1 - midpoint);
  const yesCost = market.yesBalance * market.avgYesCost;
  const noCost = market.noBalance * market.avgNoCost;
  return yesValue + noValue - yesCost - noCost;
}

/**
 * Calculate realized P&L for a position-reducing fill.
 *
 * When selling tokens, the realized P&L is:
 *   filledSize × (fillPrice − avgCost)
 *
 * Positive when selling above average cost (profit),
 * negative when selling below (loss).
 */
export function calcRealizedPnl(
  avgCost: number,
  fillPrice: number,
  filledSize: number,
): number {
  return filledSize * (fillPrice - avgCost);
}

/**
 * Calculate total P&L including realized, unrealized, and rewards.
 */
export function calcTotalPnl(
  realized: number,
  unrealized: number,
  rewards: number,
): number {
  return realized + unrealized + rewards;
}
