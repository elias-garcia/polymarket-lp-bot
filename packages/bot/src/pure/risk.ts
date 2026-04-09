import type { BotState } from "../domain/state";
import type { RiskConfig } from "../domain/config";

/**
 * Risk checks for the LP bot (dump & reset version).
 *
 * Per-market soft breakers (max_fills, max_position, realized_loss) have been
 * removed — with dump & reset, the bot is always flat so these never trigger,
 * and if they did, pausing quoting would forfeit reward-minutes.
 *
 * What remains:
 *   - Anomaly detection: pauses a market if midpoint jumps > threshold in one tick
 *   - Portfolio drawdown: hard-stops everything if total P&L hits the floor
 *   - Portfolio exposure cap: soft-trips the most-exposed markets
 *   - Daily loss: hard-stops everything if daily P&L exceeds limit
 */

// ─── Anomaly Detection ──────────────────────────────────────────────

/**
 * Check for anomalous midpoint movement (tick-to-tick).
 */
export function checkAnomaly(
  oldMidpoint: number,
  newMidpoint: number,
  maxMidpointDelta: number,
): boolean {
  if (oldMidpoint === 0) return false; // first update, no comparison
  return Math.abs(newMidpoint - oldMidpoint) > maxMidpointDelta;
}

// ─── Portfolio-level Risk ────────────────────────────────────────────

export type PortfolioExposure = Readonly<{
  totalExposureUsd: number;
  totalPnl: number;
  dailyPnl: number;
  marketExposures: ReadonlyArray<Readonly<{ marketId: string; exposureUsd: number }>>;
}>;

export function calcPortfolioExposure(state: BotState): PortfolioExposure {
  let totalExposureUsd = 0;
  let totalPnl = 0;
  const marketExposures: Array<{ marketId: string; exposureUsd: number }> = [];

  for (const [marketId, market] of Object.entries(state.markets)) {
    const exposureUsd = Math.abs(market.netExposure) * market.midpoint;
    totalExposureUsd += exposureUsd;
    totalPnl += market.realizedPnl + market.unrealizedPnl;
    marketExposures.push({ marketId, exposureUsd });
  }

  marketExposures.sort((a, b) => b.exposureUsd - a.exposureUsd);

  const dailyPnl = totalPnl - state.dailyStartingPnl;

  return { totalExposureUsd, totalPnl, dailyPnl, marketExposures };
}

export type RiskResult = Readonly<{
  breached: boolean;
  reason: "max_exposure" | "portfolio_drawdown" | "daily_loss" | null;
  details: string;
  marketsToTrip: ReadonlyArray<string>;
  hard: boolean;
}>;

export function checkPortfolioRisk(
  state: BotState,
  config: RiskConfig,
  initialCapitalUsdc: number,
): RiskResult {
  const maxDrawdownUsd = -(config.maxPortfolioDrawdownPercent * initialCapitalUsdc);
  const maxExposureUsd = config.maxTotalExposurePercent * initialCapitalUsdc;
  const maxDailyLoss = -(config.maxDailyLossPercent * initialCapitalUsdc);

  const portfolio = calcPortfolioExposure(state);
  const ok: RiskResult = {
    breached: false,
    reason: null,
    details: "",
    marketsToTrip: [],
    hard: false,
  };

  // 1. Hard drawdown check — total P&L hit the absolute floor
  if (portfolio.totalPnl < maxDrawdownUsd) {
    const allMarketIds = Object.keys(state.markets).filter(
      (id) => !state.markets[id]?.circuitBreaker.tripped,
    );
    return {
      breached: true,
      reason: "portfolio_drawdown",
      details: `Portfolio P&L $${portfolio.totalPnl.toFixed(2)} below floor $${maxDrawdownUsd.toFixed(2)} (${(config.maxPortfolioDrawdownPercent * 100).toFixed(0)}% of $${initialCapitalUsdc.toString()})`,
      marketsToTrip: allMarketIds,
      hard: true,
    };
  }

  // 2. Hard daily loss check — daily P&L exceeded limit
  if (portfolio.dailyPnl < maxDailyLoss) {
    const allMarketIds = Object.keys(state.markets).filter(
      (id) => !state.markets[id]?.circuitBreaker.tripped,
    );
    return {
      breached: true,
      reason: "daily_loss",
      details: `Daily P&L $${portfolio.dailyPnl.toFixed(2)} below limit $${maxDailyLoss.toFixed(2)} (${(config.maxDailyLossPercent * 100).toFixed(0)}% of $${initialCapitalUsdc.toString()})`,
      marketsToTrip: allMarketIds,
      hard: true,
    };
  }

  // 3. Exposure cap — soft-trip the most-exposed markets
  if (portfolio.totalExposureUsd > maxExposureUsd) {
    const marketsToTrip: string[] = [];
    let projectedExposure = portfolio.totalExposureUsd;

    for (const { marketId, exposureUsd } of portfolio.marketExposures) {
      if (state.markets[marketId]?.circuitBreaker.tripped) continue;
      marketsToTrip.push(marketId);
      projectedExposure -= exposureUsd;
      if (projectedExposure <= maxExposureUsd) break;
    }

    return {
      breached: true,
      reason: "max_exposure",
      details: `Portfolio exposure $${portfolio.totalExposureUsd.toFixed(2)} exceeds limit $${maxExposureUsd.toFixed(2)} (${(config.maxTotalExposurePercent * 100).toFixed(0)}% of $${initialCapitalUsdc.toString()}) — tripping ${marketsToTrip.length.toString()} market(s)`,
      marketsToTrip,
      hard: false,
    };
  }

  return ok;
}

/**
 * Determine if a market's anomaly-tripped circuit breaker should be reset.
 * Simple cooldown check — no escalation logic.
 */
export function shouldResetAnomaly(
  trippedAt: Date | undefined,
  now: Date,
  cooldownMs: number,
): boolean {
  if (trippedAt === undefined) return false;
  return now.getTime() - trippedAt.getTime() >= cooldownMs;
}
