import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  TickRiskEvent,
  MidpointUpdatedEvent,
} from "../domain/events";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import { checkAnomaly, shouldResetAnomaly } from "../pure/risk";

/**
 * Circuit breaker engine (LP version — dump & reset).
 *
 * Per-market anomaly detection only.
 *
 *   - Per-market soft breakers (max_fills, max_position, realized_loss):
 *     removed — dump & reset keeps the bot flat per-fill.
 *   - Portfolio-level hard stops (drawdown, daily loss, exposure cap):
 *     removed — they relied on portfolio PnL valuations that are
 *     unreliable while stranded FILL_TRIPPED inventory is held pending
 *     settlement. Per-market FILL_TRIPPED + capital allocator caps
 *     cover the real failure modes.
 *
 * Listens to:
 *   - midpoint:updated → anomaly detection + safe-range gate
 *   - tick:risk        → anomaly-cooldown auto-reset
 *
 * Emits: circuit:tripped (anomaly only), circuit:reset, market:removed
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

  function onTickRisk(event: TickRiskEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined) return;

    // Auto-reset anomaly-tripped markets once the cooldown has elapsed.
    if (
      market.circuitBreaker.tripped &&
      shouldResetAnomaly(
        market.circuitBreaker.trippedAt,
        new Date(),
        config.risk.anomalyCooldownMs,
      )
    ) {
      bus.emit("circuit:reset", { marketId: event.marketId, timestamp: new Date() });
      log.info({ marketId: event.marketId }, "Anomaly circuit breaker reset after cooldown");
    }
  }

  function onMidpointUpdated(event: MidpointUpdatedEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined || market.circuitBreaker.tripped) return;

    // Skip markets that are no longer active
    if (market.phase === "DISABLED") return;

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
      // Emit phase-changed first so market_phase_log captures the transition.
      // (market.phase is already narrowed to exclude DISABLED by the guard above.)
      bus.emit("market:phase-changed", {
        marketId: event.marketId,
        oldPhase: market.phase,
        newPhase: "DISABLED",
        reason: "midpoint_out_of_range",
        timestamp: new Date(),
      });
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
      bus.on("tick:risk", onTickRisk);
      bus.on("midpoint:updated", onMidpointUpdated);
      log.info({}, "LP Circuit breaker engine started (per-market anomaly only)");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      bus.removeListener("tick:risk", onTickRisk);
      bus.removeListener("midpoint:updated", onMidpointUpdated);
      log.info({}, "LP Circuit breaker engine stopped");
      return Promise.resolve();
    },
  };
}
