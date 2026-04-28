/**
 * Pure functions that convert raw rewards data into dollar-denominated
 * expected earnings, expected costs, and a net composite ranking score.
 *
 * Background
 * ──────────
 * Polymarket's per-LP reward formula (see `pure/depth-shield.ts`) is:
 *
 *   S(v, s) = ((v − s) / v)² × size      (zero when s ≥ v)
 *
 * and each LP's share of the market's daily reward pool is:
 *
 *   share = our_Q / sum(Q over all LPs)
 *
 * where `our_Q` is evaluated at the shielded placement tick (not best bid).
 *
 * The `share` value — already computed by `computeMarketShareFactor` in
 * `pure/depth-shield.ts` — is called `marketShareFactor` throughout the bot.
 * This module takes that share plus the market's `ratePerDay` and returns:
 *
 *   expectedDailyReward = ratePerDay × marketShareFactor          [USDC / day]
 *
 * The composite ranking score then subtracts expected costs of fills (dump
 * slippage and maker fees), so a market with high reward but high fill
 * frequency can rank below — or even score *negative* against — a quieter
 * market with smaller earnings:
 *
 *   expectedFillsPerDay = 24 × fillRiskShieldFullsPerHour
 *   dumpCostPerDay      = expectedFillsPerDay × capitalPerMarket × stopLossThreshold
 *   feeCostPerDay       = expectedFillsPerDay × capitalPerMarket × (makerFeeBps / 10_000)
 *   compositeScore      = expectedDailyReward − dumpCostPerDay − feeCostPerDay
 *
 * All outputs are in USDC/day. Scanner ranks markets by compositeScore DESC
 * and only enters those in the top-N. Markets with negative compositeScore
 * are negative-EV and should ideally be filtered out before allocation.
 */

/**
 * Compute the expected daily LP reward in USDC for a single market, given:
 *   - `ratePerDay`: market's total daily reward pool in USDC (from rewards API)
 *   - `marketShareFactor`: our estimated share of the pool at the shielded tick
 *                          (result of `computeMarketShareFactor`, ∈ [0, 1])
 *
 * The multiplication is the Polymarket rewards formula applied to dollars:
 * `marketShareFactor` already encodes the S(v, s) = ((v−s)/v)² × size weighting,
 * so scaling by `ratePerDay` gives our proportional take-home.
 *
 * Returns 0 when either input is non-positive (guards against ranking markets
 * with missing or zero data above markets with genuine earnings).
 */
export function computeExpectedDailyReward(
  ratePerDay: number,
  marketShareFactor: number,
): number {
  if (!(ratePerDay > 0) || !(marketShareFactor > 0)) return 0;
  return ratePerDay * marketShareFactor;
}

/**
 * Convert shield-fulls/hour fill-risk into expected fills/day.
 *
 *   expectedFillsPerDay = 24 × fillRiskShieldFullsPerHour
 *
 * Derivation: the depth shield is, by construction, the dollar amount of bid
 * liquidity sitting *ahead of* our order in the FIFO queue. When 1 shield's
 * worth of bid-consuming flow has hit the book, the queue ahead is gone and
 * we're filled next. So 1 shield-full/hour ≈ 1 fill/hour.
 *
 * This is a conservative upper bound — in practice other LPs refill the
 * queue between fills, so actual fills ≤ this value. The conservative bias
 * pushes the bot toward calmer markets, matching the strategy goal.
 *
 * Clamped to ≥ 0 (defensive against negative inputs).
 */
export function computeExpectedFillsPerDay(
  fillRiskShieldFullsPerHour: number,
): number {
  return 24 * Math.max(0, fillRiskShieldFullsPerHour);
}

/**
 * Compute the expected daily USD cost of dump-slippage losses on fills.
 *
 *   dumpCostPerDay = expectedFillsPerDay × capitalPerMarket × stopLossThreshold
 *
 * `stopLossThreshold` is the *abort* threshold — actual dumps usually execute
 * at better prices, so this is also an upper bound. Acceptable conservative
 * bias: real dump cost ≤ this value.
 *
 * Returns 0 if any input is non-positive.
 */
export function computeDumpCostPerDay(
  expectedFillsPerDay: number,
  capitalPerMarket: number,
  stopLossThreshold: number,
): number {
  if (!(expectedFillsPerDay > 0) || !(capitalPerMarket > 0) || !(stopLossThreshold > 0)) return 0;
  return expectedFillsPerDay * capitalPerMarket * stopLossThreshold;
}

/**
 * Compute the expected daily USD cost of maker fees on fills.
 *
 *   feeCostPerDay = expectedFillsPerDay × capitalPerMarket × (makerFeeBps / 10_000)
 *
 * `makerFeeBps` is the per-fill fee charged by the exchange in basis points
 * (e.g. 50 = 0.5%). LP-reward markets are universally 0 bps maker — this term
 * is therefore zero in steady state. The cost is still computed so the
 * composite score reflects the true after-fee EV if Polymarket ever
 * introduces a non-zero maker fee on the rewards feed.
 *
 * Returns 0 if any input is non-positive.
 */
export function computeFeeCostPerDay(
  expectedFillsPerDay: number,
  capitalPerMarket: number,
  makerFeeBps: number,
): number {
  if (!(expectedFillsPerDay > 0) || !(capitalPerMarket > 0) || !(makerFeeBps > 0)) return 0;
  return expectedFillsPerDay * capitalPerMarket * (makerFeeBps / 10_000);
}

/**
 * Net composite ranking score in USDC/day.
 *
 *   compositeScore = expectedDailyReward − dumpCostPerDay − feeCostPerDay
 *
 * Can go negative when expected fill costs exceed expected rewards — these
 * markets are negative-EV and should be skipped or, at worst, ranked below
 * any positive-EV alternative.
 *
 * No clamping: a negative score is meaningful information, not a defect.
 */
export function computeCompositeScore(
  expectedDailyReward: number,
  dumpCostPerDay: number,
  feeCostPerDay: number,
): number {
  return expectedDailyReward - dumpCostPerDay - feeCostPerDay;
}
