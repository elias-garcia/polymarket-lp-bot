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
 * The composite ranking score divides expected reward by (1 + expected fill
 * events), so a quiet market with low fill rate ranks above an equally
 * rewarded but high-flow market — without claiming to know the dollar cost
 * of a fill (the unwind engine handles realised exit cost; the four safety
 * belts cap downside per market and per fill):
 *
 *   expectedFillsPerDay = 24 × fillRiskQueueEatsPerHour
 *   compositeScore      = expectedDailyReward / (1 + expectedFillsPerDay)
 *
 * All outputs are in USDC/day. Scanner ranks markets by compositeScore DESC
 * and only enters those in the top-N. `dumpCostPerDay` and `feeCostPerDay`
 * are still computed (as informative diagnostics surfaced in the dashboard)
 * but no longer affect ranking.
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
 * Composite ranking score in USDC/day.
 *
 *   compositeScore = expectedDailyReward / (1 + expectedFillsPerDay)
 *
 * Two ingredients only — both observable, no assumed dollar costs:
 *   • expectedDailyReward: rewards we'd earn while quoted (Polymarket pool × share)
 *   • expectedFillsPerDay: probability we'll be filled, derived from
 *     vol-12h/queue-ahead per leg
 *
 * Reasoning for the form:
 *   • Higher reward → higher score (linear in numerator).
 *   • Higher fillRisk → lower score (each expected fill increments the
 *     denominator by 1 unit).
 *   • The "+1" anchors the denominator at "always quoting": a market with
 *     0 expected fills/day scores `reward / 1 = reward`. It's regularisation
 *     to avoid divide-by-zero, not a tuning parameter.
 *
 * What's deliberately NOT here:
 *   • No assumed dollar cost per fill (stopLossThreshold × capital, spread ×
 *     capital, or a flat "$X/fill" — all of those are guesses about realised
 *     unwind slippage). The unwind engine handles realised exit cost; the
 *     four safety belts (maxPosition, stopLoss-gated FAK,
 *     skipMarketsStartingWithinHours, passive→FAK ladder) cap downside per
 *     market and per fill. The scoring formula no longer needs to act as a
 *     third safety net.
 *   • No fee cost subtraction (LP markets are 0 maker fee in steady state).
 *
 * `dumpCostPerDay` and `feeCostPerDay` remain available as functions for
 * dashboard diagnostics, but they no longer feed compositeScore.
 *
 * Returns 0 for non-positive reward (markets with zero share factor produce
 * 0 reward and shouldn't be ranked). Otherwise returns a positive number —
 * there's no negative regime now.
 */
export function computeCompositeScore(
  expectedDailyReward: number,
  expectedFillsPerDay: number,
): number {
  if (expectedDailyReward <= 0) return 0;
  return expectedDailyReward / (1 + expectedFillsPerDay);
}
