import type EventEmitter from "eventemitter3";
import type { BotEvents, SnapshotMarketEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { DbAdapter } from "../adapters/db";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Snapshot engine — persists market runtime state to the DB.
 *
 * Listens to: snapshot:market
 *
 * On each event, reads the current MarketState from the store and
 * upserts it into `market_runtime_state`. Fire-and-forget: errors
 * are logged but never block the event bus.
 */
// ─── Dependencies ─────────────────────────────────────────────────

export type SnapshotEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  db: DbAdapter;
  log: LogAdapter;
};

export function createSnapshotEngine({
  bus,
  store,
  db,
  log,
}: SnapshotEngineDeps): Engine {
  function onSnapshot(event: SnapshotMarketEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];

    if (market === undefined) {
      return;
    }

    // Fire-and-forget — don't block the event bus
    void db.upsertMarketRuntimeState(event.marketId, market).catch((err: unknown) => {
      log.error(
        { error: err, marketId: event.marketId, trigger: event.trigger },
        "Failed to persist market runtime state",
      );
    });
  }

  return {
    start(): Promise<void> {
      bus.on("snapshot:market", onSnapshot);
      log.info({}, "Snapshot engine started");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      bus.removeListener("snapshot:market", onSnapshot);
      log.info({}, "Snapshot engine stopped");
      return Promise.resolve();
    },
  };
}
