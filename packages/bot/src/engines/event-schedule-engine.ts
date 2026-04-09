import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  PreGameExitEvent,
  EventStartedEvent,
  MarketPhaseChangedEvent,
  MarketsRefreshedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Event Schedule Engine.
 *
 * The most critical engine for pre-game-only LP strategy.
 *
 * On every tick, it checks each active market's eventStartTime against
 * the current time. When within preGameExitMinutes of the scheduled start:
 *
 *  1. Emits schedule:pre-game-exit → order manager cancels all orders
 *  2. Transitions market to PRE_GAME_EXIT phase
 *  3. At T=0 (event start), emits schedule:event-started
 *  4. If enableLiveMode: LP spread engine re-enters with wide spreads
 *  5. If not: market stays out until reward period ends
 *
 * Also responsible for initial ELIGIBLE → ACTIVE phase transitions
 * (when a new market has been added by the reward scanner and has data).
 */

export type EventScheduleEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  log: LogAdapter;
};

export function createEventScheduleEngine({
  bus,
  store,
  config,
  log,
}: EventScheduleEngineDeps): Engine {
  // Track which markets have already had their pre-game-exit triggered
  // to avoid duplicate emissions on repeated ticks
  const preGameExitTriggered = new Set<MarketId>();
  const eventStartTriggered = new Set<MarketId>();

  function checkMarket(marketId: MarketId): void {
    const state = store.getState();
    const market = state.markets[marketId];
    const marketConfig = state.marketConfigs[marketId];

    if (market === undefined || marketConfig === undefined) return;
    if (market.circuitBreaker.hardTripped) return;

    const nowMs = Date.now();
    const { preGameExitMinutes, enableLiveMode } = config.eventSchedule;

    // ─── ELIGIBLE → ACTIVE ─────────────────────────────────────────
    // When a market is ELIGIBLE and has a midpoint, activate it.
    if (market.phase === "ELIGIBLE" && market.midpoint > 0) {
      // Check if event has already started (shouldn't quote if event is live)
      if (marketConfig.eventStartTime !== null) {
        const startMs = new Date(marketConfig.eventStartTime).getTime();
        if (!isNaN(startMs) && nowMs >= startMs) {
          // Event already started — transition to PRE_GAME_EXIT so the market
          // is properly parked and won't be re-checked on every subsequent tick.
          log.info(
            { marketId, eventStartTime: marketConfig.eventStartTime },
            "Event already started, skipping activation and parking market",
          );
          const phaseEvent: MarketPhaseChangedEvent = {
            marketId,
            oldPhase: "ELIGIBLE",
            newPhase: "PRE_GAME_EXIT",
            reason: "event_already_started",
            timestamp: new Date(),
          };
          bus.emit("market:phase-changed", phaseEvent);
          return;
        }
      }

      log.info({ marketId }, "Market eligible and has midpoint — activating for LP quoting");
      const event: MarketPhaseChangedEvent = {
        marketId,
        oldPhase: "ELIGIBLE",
        newPhase: "ACTIVE",
        reason: "midpoint_received",
        timestamp: new Date(),
      };
      bus.emit("market:phase-changed", event);
      return;
    }

    // Only process timing logic for ACTIVE markets with a scheduled event
    if (market.phase !== "ACTIVE") return;
    if (marketConfig.eventStartTime === null) return;

    const eventStartMs = new Date(marketConfig.eventStartTime).getTime();
    if (isNaN(eventStartMs)) return;

    const msUntilStart = eventStartMs - nowMs;
    const minutesUntilStart = msUntilStart / 60_000;

    // ─── Missed pre-game exit (bot restarted after game started) ──────
    // If the market is still ACTIVE but the event has already passed its
    // start time, the normal pre-game exit window was missed. Cancel orders
    // immediately and emit event-started in one shot.
    if (msUntilStart <= 0 && !preGameExitTriggered.has(marketId)) {
      preGameExitTriggered.add(marketId);
      eventStartTriggered.add(marketId);

      log.warn(
        { marketId, eventStartTime: marketConfig.eventStartTime },
        "Event already started while market was ACTIVE — triggering immediate exit",
      );

      bus.emit("schedule:pre-game-exit", {
        marketId,
        eventStartTime: new Date(eventStartMs),
        minutesRemaining: 0,
        timestamp: new Date(),
      } satisfies PreGameExitEvent);

      bus.emit("market:phase-changed", {
        marketId,
        oldPhase: "ACTIVE",
        newPhase: "PRE_GAME_EXIT",
        reason: "event_already_started",
        timestamp: new Date(),
      } satisfies MarketPhaseChangedEvent);

      bus.emit("schedule:event-started", {
        marketId,
        liveModeEnabled: enableLiveMode,
        timestamp: new Date(),
      } satisfies EventStartedEvent);

      const newPhase = enableLiveMode ? "LIVE" : "PRE_GAME_EXIT";
      bus.emit("market:phase-changed", {
        marketId,
        oldPhase: "PRE_GAME_EXIT",
        newPhase,
        reason: "event_started",
        timestamp: new Date(),
      } satisfies MarketPhaseChangedEvent);

      return;
    }

    // ─── Pre-Game Exit ─────────────────────────────────────────────
    if (
      minutesUntilStart <= preGameExitMinutes &&
      minutesUntilStart > 0 &&
      !preGameExitTriggered.has(marketId)
    ) {
      preGameExitTriggered.add(marketId);

      log.info(
        {
          marketId,
          minutesRemaining: minutesUntilStart.toFixed(1),
          eventStartTime: marketConfig.eventStartTime,
        },
        "Pre-game exit: cancelling orders before event start",
      );

      bus.emit("schedule:pre-game-exit", {
        marketId,
        eventStartTime: new Date(eventStartMs),
        minutesRemaining: minutesUntilStart,
        timestamp: new Date(),
      } satisfies PreGameExitEvent);

      bus.emit("market:phase-changed", {
        marketId,
        oldPhase: "ACTIVE",
        newPhase: "PRE_GAME_EXIT",
        reason: `pre_game_exit_${minutesUntilStart.toFixed(1)}_min`,
        timestamp: new Date(),
      } satisfies MarketPhaseChangedEvent);
    }

    // ─── Event Started ─────────────────────────────────────────────
    if (msUntilStart <= 0 && !eventStartTriggered.has(marketId)) {
      eventStartTriggered.add(marketId);

      log.info(
        { marketId, enableLiveMode },
        "Event started — transitioning market phase",
      );

      bus.emit("schedule:event-started", {
        marketId,
        liveModeEnabled: enableLiveMode,
        timestamp: new Date(),
      } satisfies EventStartedEvent);

      const newPhase = enableLiveMode ? "LIVE" : "PRE_GAME_EXIT";
      bus.emit("market:phase-changed", {
        marketId,
        oldPhase: "PRE_GAME_EXIT",
        newPhase,
        reason: "event_started",
        timestamp: new Date(),
      } satisfies MarketPhaseChangedEvent);
    }
  }

  function onTickSpread(event: { marketId: MarketId }): void {
    checkMarket(event.marketId);
  }

  function onMidpointUpdated(event: { marketId: MarketId }): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    // Only react to midpoint updates for ELIGIBLE markets —
    // all other phase transitions are timing-based and handled on tick.
    if (market !== undefined && market.phase === "ELIGIBLE") {
      checkMarket(event.marketId);
    }
  }

  /**
   * When a market is re-added by the reward scanner after being disabled,
   * the state reducer resets its phase to ELIGIBLE (see `reduceMarketsRefreshed`).
   * At that point the dedup sets must be cleared so the pre-game-exit and
   * event-started events fire correctly in the new activation cycle.
   *
   * Note: markets only transition back to ELIGIBLE via the re-add path,
   * never via normal lifecycle, so clearing on any ELIGIBLE transition is safe.
   */
  function onMarketsRefreshed(_event: MarketsRefreshedEvent): void {
    // Any market that is now ELIGIBLE (just re-added) needs a fresh dedup state.
    // Walk the current marketConfigs — only active markets are in there.
    const state = store.getState();
    for (const marketId of Object.keys(state.marketConfigs)) {
      const market = state.markets[marketId];
      if (market?.phase === "ELIGIBLE" && preGameExitTriggered.has(marketId)) {
        preGameExitTriggered.delete(marketId);
        eventStartTriggered.delete(marketId);
        log.debug({ marketId }, "Event schedule: cleared dedup sets for re-added ELIGIBLE market");
      }
    }
  }

  return {
    start(): Promise<void> {
      bus.on("tick:spread", onTickSpread);
      bus.on("midpoint:updated", onMidpointUpdated);
      bus.on("markets:refreshed", onMarketsRefreshed);
      log.info(
        {
          preGameExitMinutes: config.eventSchedule.preGameExitMinutes,
          enableLiveMode: config.eventSchedule.enableLiveMode,
        },
        "Event schedule engine started",
      );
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
      bus.removeListener("tick:spread", onTickSpread);
      bus.removeListener("midpoint:updated", onMidpointUpdated);
      bus.removeListener("markets:refreshed", onMarketsRefreshed);
      preGameExitTriggered.clear();
      eventStartTriggered.clear();
      log.info({}, "Event schedule engine stopped");
      return Promise.resolve();
    },
  };
}
