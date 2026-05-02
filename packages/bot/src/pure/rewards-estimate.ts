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
 * Compute a per-day USD estimate of dump-slippage losses on fills.
 *
 *   dumpCostPerDay = expectedFillsPerDay × capitalPerMarket × lossPerFillFraction
 *
 * STATUS: diagnostic only. As of 2026-04-30 this no longer feeds
 * compositeScore — the ranking formula is now `reward / (1 + fills/day)`
 * with no assumed dollar cost per fill. We still compute and persist
 * dumpCostPerDay so operators can see "if every fill realised the full
 * round-trip spread cost, this is what we'd lose per day" as a
 * sanity-check column in the markets dashboard.
 *
 * The `lossPerFillFraction` arg is intentionally generic — historical
 * call sites used `stopLossThreshold` (worst-case ceiling), then
 * `marketSpread / mid` (round-trip transaction cost). Callers pass
 * whichever fraction they want to model.
 *
 * Returns 0 if any input is non-positive.
 */
export function computeDumpCostPerDay(
  expectedFillsPerDay: number,
  capitalPerMarket: number,
  lossPerFillFraction: number,
): number {
  if (!(expectedFillsPerDay > 0) || !(capitalPerMarket > 0) || !(lossPerFillFraction > 0)) return 0;
  return expectedFillsPerDay * capitalPerMarket * lossPerFillFraction;
}

/**
 * Compute a per-day USD estimate of maker fees on fills.
 *
 *   feeCostPerDay = expectedFillsPerDay × capitalPerMarket × (makerFeeBps / 10_000)
 *
 * STATUS: diagnostic only — see `computeDumpCostPerDay`. LP reward
 * markets are universally 0 bps maker, so this is always zero in
 * steady state. Retained as an audit hook in case Polymarket ever
 * introduces a non-zero maker fee on the rewards feed; surfaced in
 * the dashboard, but no longer feeds compositeScore.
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
