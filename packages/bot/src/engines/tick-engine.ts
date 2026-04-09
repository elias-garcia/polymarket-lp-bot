import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { MarketId } from "../domain/market";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { DbAdapter } from "../adapters/db";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Tick engine (LP version) — drives the main scheduling loop.
 *
 * Every `config.tickIntervalMs` milliseconds:
 *   1. Hot-reload market configs from state (populated by reward scanner)
 *   2. Iterate all active markets and emit tick events:
 *      - tick:spread  (every tick) → triggers lp-spread-engine, event-schedule-engine
 *      - tick:risk    (every tick) → triggers circuit-breaker-engine
 *   3. Portfolio-level risk check once per tick
 *   4. Daily UTC reset detection
 *
 * Key differences from MM bot:
 *   - No TRADING_STAGES or DB stage-based market loading
 *     Market configs are owned by the reward scanner → state.marketConfigs
 *   - No tick:merge event (LP bot doesn't merge; positions are held to settlement)
 *   - market:removed events are driven by the reward scanner, not the tick engine
 */

// ─── Dependencies ─────────────────────────────────────────────────

export type TickEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  db: DbAdapter;
  log: LogAdapter;
};

export function createTickEngine({
  bus,
  store,
  config,
  db: _db,
  log,
}: TickEngineDeps): Engine {
  let tickCount = 0;
  let intervalHandle: NodeJS.Timeout | null = null;
  let currentUtcDate: string = new Date().toISOString().slice(0, 10);

  function checkDailyReset(now: Date): void {
    const todayUtc = now.toISOString().slice(0, 10);

    if (todayUtc !== currentUtcDate) {
      const state = store.getState();

      let currentTotalPnl = 0;
      for (const market of Object.values(state.markets)) {
        currentTotalPnl += market.realizedPnl + market.unrealizedPnl;
      }
      const previousDayPnl = currentTotalPnl - state.dailyStartingPnl;

      bus.emit("daily:reset", {
        previousDayPnl,
        newStartingPnl: currentTotalPnl,
        timestamp: now,
      });

      currentUtcDate = todayUtc;
      log.info({ previousDayPnl, newStartingPnl: currentTotalPnl }, "Daily PnL reset");
    }
  }

  async function onTick(): Promise<void> {
    try {
      const now = new Date();

      checkDailyReset(now);

      // Market configs are managed by the reward scanner — read directly from state.
      // The reward scanner emits "markets:refreshed" when configs change, which
      // updates state.marketConfigs via the reducer.
      const state = store.getState();
      const marketIds: ReadonlyArray<MarketId> = Object.keys(state.marketConfigs);

      if (marketIds.length === 0) {
        log.debug({}, "No active LP markets — waiting for reward scanner");
        return;
      }

      for (const marketId of marketIds) {
        // Skip hard-tripped or disabled markets
        const market = state.markets[marketId];
        if (market?.circuitBreaker.hardTripped) {
          continue;
        }

        bus.emit("tick:spread", { marketId, tickCount, timestamp: now });
        bus.emit("tick:risk", { marketId, tickCount, timestamp: now });
      }

      // Portfolio-level risk check — runs once after all per-market checks
      bus.emit("tick:portfolio-risk", { tickCount, timestamp: now });

      // Periodic fill-rate summary (every 20 ticks ≈ 5 min at 15s interval)
      if (tickCount > 0 && tickCount % 20 === 0) {
        for (const marketId of marketIds) {
          const m = state.markets[marketId];
          if (m === undefined) continue;
          const fm = m.fillMetrics;
          if (fm.totalOrdersPlaced === 0) continue;

          const fillRateCount =
            fm.totalOrdersFilled / fm.totalOrdersPlaced;
          const fillRateSize =
            fm.totalPlacedSize > 0 ? fm.totalFilledSize / fm.totalPlacedSize : 0;

          const cfg = state.marketConfigs[marketId];
          const title = cfg !== undefined && "title" in cfg ? (cfg as { title: string }).title : marketId;

          log.info(
            {
              marketId,
              title,
              ordersPlaced: fm.totalOrdersPlaced,
              ordersFilled: fm.totalOrdersFilled,
              fillRateCount: `${(fillRateCount * 100).toFixed(1)}%`,
              totalPlacedSize: fm.totalPlacedSize,
              totalFilledSize: fm.totalFilledSize,
              fillRateSize: `${(fillRateSize * 100).toFixed(1)}%`,
              dailyFillCount: fm.dailyFillCount,
              avgFillCost: fm.avgFillCost.toFixed(4),
            },
            "Fill rate summary",
          );
        }
      }

      tickCount++;
    } catch (error: unknown) {
      log.error({ error }, "Tick loop error");
    }
  }

  return {
    start(): Promise<void> {
      tickCount = 0;
      intervalHandle = setInterval(() => void onTick(), config.tickIntervalMs);
      log.info({ tickIntervalMs: config.tickIntervalMs }, "LP Tick engine started");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      if (intervalHandle !== null) {
        clearInterval(intervalHandle);
        intervalHandle = null;
      }
      log.info({}, "LP Tick engine stopped");
      return Promise.resolve();
    },
  };
}
