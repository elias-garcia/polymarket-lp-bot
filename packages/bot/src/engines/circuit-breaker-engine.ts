import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  TickPortfolioRiskEvent,
  MidpointUpdatedEvent,
} from "../domain/events";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import {
  checkAnomaly,
  checkPortfolioRisk,
  shouldResetAnomaly,
} from "../pure/risk";

/**
 * Circuit breaker engine (LP version — dump & reset).
 *
 * Simplified from the MM bot:
 *   - No per-market soft breakers (max_fills, max_position, realized_loss)
 *     → dump & reset keeps the bot flat, so these never trigger meaningfully,
 *       and pausing quoting forfeits reward-minutes.
 *   - Anomaly detection remains: pauses a market on anomalyThreshold midpoint jump
 *   - Portfolio-level hard stops remain: daily loss + drawdown + exposure cap
 *
 * Listens to:
 *   - tick:portfolio-risk → global drawdown / daily loss / exposure checks
 *   - midpoint:updated    → per-market anomaly detection
 *
 * Emits: circuit:tripped, circuit:reset
 */

export type CircuitBreakerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  log: LogAdapter;
};

export function createCircuitBreakerEngine({
  bus,
  store,
  config,
  log,
}: CircuitBreakerEngineDeps): Engine {

  function onTickPortfolioRisk(_event: TickPortfolioRiskEvent): void {
    const state = store.getState();

    // Check for anomaly-tripped markets that are eligible for reset
    for (const [marketId, market] of Object.entries(state.markets)) {
      if (
        market.circuitBreaker.tripped &&
        !market.circuitBreaker.hardTripped &&
        shouldResetAnomaly(
          market.circuitBreaker.trippedAt,
          new Date(),
          config.risk.anomalyCooldownMs,
        )
      ) {
        bus.emit("circuit:reset", { marketId, timestamp: new Date() });
        log.info({ marketId }, "Anomaly circuit breaker reset after cooldown");
      }
    }

    // Check portfolio-level risk (drawdown, daily loss, exposure).
    // With dynamic allocation, total capital is always fully deployed.
    const deployedCapitalUsdc = config.orderSizing.totalCapital;
    const result = checkPortfolioRisk(state, config.risk, deployedCapitalUsdc);

    if (!result.breached) return;

    for (const marketId of result.marketsToTrip) {
      bus.emit("circuit:tripped", {
        marketId,
        reason: result.reason === "portfolio_drawdown"
          ? "portfolio_drawdown"
          : result.reason === "daily_loss"
            ? "daily_loss"
            : "max_exposure",
        details: result.details,
        hard: result.hard,
        timestamp: new Date(),
      });
    }

    if (result.hard) {
      log.error(
        { reason: result.reason, details: result.details, marketsTripped: result.marketsToTrip.length },
        "EMERGENCY STOP — all markets hard-tripped",
      );
    } else {
      log.warn(
        { reason: result.reason, details: result.details, marketsTripped: result.marketsToTrip.length },
        "Portfolio exposure limit exceeded — tripping most-exposed markets",
      );
    }
  }

  function onMidpointUpdated(event: MidpointUpdatedEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined || market.circuitBreaker.tripped) return;

    // Skip markets that are no longer active (removed or parked pre-game)
    if (market.phase === "DISABLED" || market.phase === "PRE_GAME_EXIT") return;

    // Skip on first midpoint (bootstrap from 0 → real price)
    if (event.oldPrice === 0) return;

    // If midpoint drifted outside the safe quoting range, remove the market.
    // Leave orders on the book for now — order-manager handles cancellation
    // on market:removed. This frees the slot for a better market immediately.
    if (event.newPrice < 0.10 || event.newPrice > 0.90) {
      log.warn(
        { marketId: event.marketId, midpoint: event.newPrice },
        "Midpoint outside safe range [0.10, 0.90] — removing market",
      );
      bus.emit("market:removed", {
        marketId: event.marketId,
        reason: "disabled",
        timestamp: new Date(),
      });
      return;
    }

    if (checkAnomaly(event.oldPrice, event.newPrice, config.risk.anomalyThreshold)) {
      const delta = Math.abs(event.newPrice - event.oldPrice).toFixed(4);
      bus.emit("circuit:tripped", {
        marketId: event.marketId,
        reason: "anomaly",
        details: `Midpoint moved ${delta} in single update (threshold: ${config.risk.anomalyThreshold.toString()})`,
        hard: false,
        timestamp: new Date(),
      });
      log.warn(
        { marketId: event.marketId, delta },
        "Anomaly detected — circuit breaker tripped",
      );
    }
  }

  return {
    start(): Promise<void> {
      bus.on("tick:portfolio-risk", onTickPortfolioRisk);
      bus.on("midpoint:updated", onMidpointUpdated);
      log.info({}, "LP Circuit breaker engine started (global stops + anomaly only)");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      bus.removeListener("tick:portfolio-risk", onTickPortfolioRisk);
      bus.removeListener("midpoint:updated", onMidpointUpdated);
      log.info({}, "LP Circuit breaker engine stopped");
      return Promise.resolve();
    },
  };
}
