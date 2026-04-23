import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  MarketPhaseChangedEvent,
  MarketsRefreshedEvent,
  MidpointUpdatedEvent,
  MarketRemovedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Event Schedule Engine.
 *
 * Owns two lifecycle transitions:
 *
 *  1. ELIGIBLE → ACTIVE
 *     When a new market is added by the reward scanner it starts in ELIGIBLE.
 *     Once the data-feed delivers the first midpoint, this engine promotes it
 *     to ACTIVE so the LP spread engine begins quoting.
 *
 *  2. Midpoint safe-range removal
 *     If a market's midpoint drifts outside [0.10, 0.90] the market is no
 *     longer safe to quote (extremes imply an imminent resolution and the
 *     book can behave erratically). The engine emits `market:phase-changed →
 *     DISABLED` + `market:removed` with reason "midpoint_out_of_range" so the
 *     slot can be reused by the scanner for a better market.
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

    // ─── ELIGIBLE → ACTIVE ─────────────────────────────────────────
    // When a market is ELIGIBLE and has received its first midpoint, activate it.
    //
    // Guard: the market must still be in marketConfigs. A market can be ELIGIBLE
    // in state.markets but no longer in marketConfigs when:
    //   • The scanner evicted it from its desired set in the same markets:refreshed
    //     cycle that (re)activated other markets. The reducer leaves evicted markets
    //     in state.markets as ELIGIBLE (they're not in the payload, so untouched),
    //     but the scanner has already replaced marketConfigs with the new desired set.
    //   • Example: reconciler loaded 14 markets from DB as ELIGIBLE; scanner
    //     added 15 (outranking one old market); that outranked market stayed
    //     ELIGIBLE in state.markets but wasn't in the new marketConfigs. When WS
    //     delivered its next midpoint it would have gone ACTIVE → ghost 16th market.
    if (state.marketConfigs[marketId] === undefined) return;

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

  function onMidpointUpdated(event: MidpointUpdatedEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined) return;

    // ─── Safe-range removal ───────────────────────────────────────
    // Skip DISABLED markets (already removed) and the first-ever midpoint
    // (bootstrap from 0 → real price triggers oldPrice === 0).
    if (market.phase !== "DISABLED" && event.oldPrice !== 0) {
      if (event.newPrice < 0.10 || event.newPrice > 0.90) {
        log.warn(
          { marketId: event.marketId, midpoint: event.newPrice },
          "Midpoint outside safe range [0.10, 0.90] — removing market",
        );
        // Emit phase-changed first so market_phase_log captures the transition.
        // (market.phase is narrowed to exclude DISABLED by the guard above.)
        bus.emit("market:phase-changed", {
          marketId: event.marketId,
          oldPhase: market.phase,
          newPhase: "DISABLED",
          reason: "midpoint_out_of_range",
          timestamp: new Date(),
        });
        const removedEvent: MarketRemovedEvent = {
          marketId: event.marketId,
          reason: "midpoint_out_of_range",
          timestamp: new Date(),
        };
        bus.emit("market:removed", removedEvent);
        return;
      }
    }

    // ─── ELIGIBLE → ACTIVE ────────────────────────────────────────
    if (market.phase === "ELIGIBLE") {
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
      log.info({}, "Event schedule engine started (ELIGIBLE → ACTIVE + safe-range removal)");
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
