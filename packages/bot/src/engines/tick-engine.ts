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
 *      - tick:risk    (every tick) → generic per-market risk tick (currently no consumer;
 *                                    kept for DB auditability + future hooks)
 *   3. Daily UTC reset detection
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

  // ─── Startup gate ─────────────────────────────────────────────────
  //
  // At boot `state.marketConfigs` is hydrated from the DB — the persisted
  // set from the last run, which may contain markets that are no longer
  // eligible (rewards ended, score dropped, market resolved). If the tick
  // engine starts iterating that set immediately, it emits per-market
  // `tick:spread` / `tick:risk` events for stale markets. Downstream
  // engines (lp-spread, order-manager) have their own gates, but the tick
  // emissions still show up in logs and make the bot look like it's
  // "running" on markets that shouldn't be traded.
  //
  // We wait for the reward scanner's first `markets:refreshed` before
  // emitting any per-market ticks.
  let warmedUp = false;
  function onMarketsRefreshed(): void {
    if (warmedUp) return;
    warmedUp = true;
    log.info({}, "Tick engine warmed up — first reward scan complete, resuming per-market ticks");
  }

  async function onTick(): Promise<void> {
    try {
      const now = new Date();

      // Market configs are managed by the reward scanner — read directly from state.
      // The reward scanner emits "markets:refreshed" when configs change, which
      // updates state.marketConfigs via the reducer.
      // Startup gate: don't iterate persisted marketConfigs until the
      // reward scanner has validated them. See `warmedUp` declaration above.
      if (!warmedUp) {
        log.debug({}, "Tick engine not yet warmed up (waiting for first reward scan) — skipping per-market ticks");
        return;
      }

      const state = store.getState();
      // Skip FILL_TRIPPED markets — they keep their config for tokenId routing
      // (partial-fill dump, late events) but should not receive further ticks.
      const marketIds: ReadonlyArray<MarketId> = Object.keys(state.marketConfigs).filter(
        (id): id is MarketId => state.markets[id]?.phase !== "FILL_TRIPPED",
      );

      if (marketIds.length === 0) {
        log.debug({}, "No active LP markets — waiting for reward scanner");
        return;
      }

      for (const marketId of marketIds) {
        bus.emit("tick:spread", { marketId, tickCount, timestamp: now });
        bus.emit("tick:risk", { marketId, tickCount, timestamp: now });
      }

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
      log.error({ err: error }, "Tick loop error");
    }
  }

  return {
    start(): Promise<void> {
      tickCount = 0;
      warmedUp = false;
      bus.on("markets:refreshed", onMarketsRefreshed);
      intervalHandle = setInterval(() => void onTick(), config.tickIntervalMs);
      log.info({ tickIntervalMs: config.tickIntervalMs }, "LP Tick engine started — gated until first reward scan");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      if (intervalHandle !== null) {
        clearInterval(intervalHandle);
        intervalHandle = null;
      }
      bus.removeListener("markets:refreshed", onMarketsRefreshed);
      warmedUp = false;
      log.info({}, "LP Tick engine stopped");
      return Promise.resolve();
    },
  };
}
