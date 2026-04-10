import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  MarketPhaseChangedEvent,
  MarketsRefreshedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Event Schedule Engine.
 *
 * Responsible for the ELIGIBLE → ACTIVE phase transition only.
 *
 * When a new market is added by the reward scanner it starts in ELIGIBLE.
 * Once the data-feed delivers the first midpoint, this engine promotes it
 * to ACTIVE so the LP spread engine begins quoting.
 *
 * Note: markets with a start time very close to now are excluded by the
 * scanner's `skipMarketsStartingWithinHours` filter, so there is no need
 * for a separate pre-game exit mechanism — the scanner will naturally drop
 * any market as it crosses the time threshold on the next poll cycle.
 */

export type EventScheduleEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  log: LogAdapter;
};

export function createEventScheduleEngine({
  bus,
  store,
  log,
}: EventScheduleEngineDeps): Engine {
  function checkMarket(marketId: MarketId): void {
    const state = store.getState();
    const market = state.markets[marketId];

    if (market === undefined) return;
    if (market.circuitBreaker.hardTripped) return;

    // ─── ELIGIBLE → ACTIVE ─────────────────────────────────────────
    // When a market is ELIGIBLE and has received its first midpoint, activate it.
    if (market.phase === "ELIGIBLE" && market.midpoint > 0) {
      log.info({ marketId }, "Market eligible and has midpoint — activating for LP quoting");
      const event: MarketPhaseChangedEvent = {
        marketId,
        oldPhase: "ELIGIBLE",
        newPhase: "ACTIVE",
        reason: "midpoint_received",
        timestamp: new Date(),
      };
      bus.emit("market:phase-changed", event);
    }
  }

  function onMidpointUpdated(event: { marketId: MarketId }): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    // Only react to midpoint updates for ELIGIBLE markets.
    if (market !== undefined && market.phase === "ELIGIBLE") {
      checkMarket(event.marketId);
    }
  }

  /**
   * When a market is re-added by the reward scanner after being disabled,
   * the state reducer resets its phase to ELIGIBLE. Trigger a check
   * immediately in case it already has a midpoint.
   */
  function onMarketsRefreshed(_event: MarketsRefreshedEvent): void {
    const state = store.getState();
    for (const marketId of Object.keys(state.marketConfigs)) {
      const market = state.markets[marketId];
      if (market?.phase === "ELIGIBLE" && market.midpoint > 0) {
        checkMarket(marketId);
      }
    }
  }

  return {
    start(): Promise<void> {
      bus.on("midpoint:updated", onMidpointUpdated);
      bus.on("markets:refreshed", onMarketsRefreshed);
      log.info({}, "Event schedule engine started (ELIGIBLE → ACTIVE transitions only)");
      return Promise.resolve();
    },

    onReady(): void {
      const state = store.getState();
      let promoted = 0;
      for (const marketId of Object.keys(state.marketConfigs)) {
        const market = state.markets[marketId];
        if (
          market !== undefined &&
          market.phase === "ELIGIBLE" &&
          market.midpoint > 0
        ) {
          checkMarket(marketId);
          promoted++;
        }
      }
      if (promoted > 0) {
        log.info(
          { promoted },
          "Startup sweep: promoted ELIGIBLE markets with midpoints to ACTIVE",
        );
      }
    },

    stop(): Promise<void> {
      bus.removeListener("midpoint:updated", onMidpointUpdated);
      bus.removeListener("markets:refreshed", onMarketsRefreshed);
      log.info({}, "Event schedule engine stopped");
      return Promise.resolve();
    },
  };
}
