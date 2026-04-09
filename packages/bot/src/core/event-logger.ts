import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { DbAdapter } from "../adapters/db";
import type { LogAdapter } from "../domain/log";

export type EventLogger = {
  /** Stop listening to bus events. */
  destroy(): void;
};

/**
 * Create an event logger that subscribes to all bus events and
 * inserts them into typed per-event tables.
 *
 * Each event is written to the DB immediately (fire-and-forget).
 *
 * Adding a new event type only requires adding one handler + subscribe call.
 */
export function createEventLogger({
  db,
  bus,
  log,
}: {
  db: DbAdapter;
  bus: EventEmitter<BotEvents>;
  log: LogAdapter;
}): EventLogger {
  const err = (event: string) => (e: unknown) => {
    log.error({ error: e, event }, "Failed to write event to DB");
  };

  const handlers = {
    "midpoint:updated": (e: BotEvents["midpoint:updated"][0]) => {
      db.insertMidpointEvent(e).catch(err("midpoint:updated"));
    },
    "order:filled": (e: BotEvents["order:filled"][0]) => {
      db.insertFillEvent(e).catch(err("order:filled"));
    },
    "order:placed": (e: BotEvents["order:placed"][0]) => {
      db.insertOrderPlacedEvent(e).catch(err("order:placed"));
    },
    "order:cancelled": (e: BotEvents["order:cancelled"][0]) => {
      db.insertOrderCancelledEvent(e).catch(err("order:cancelled"));
    },
    "lp:spread-calculated": (e: BotEvents["lp:spread-calculated"][0]) => {
      db.insertLpSpreadEvent(e).catch(err("lp:spread-calculated"));
    },
    "lp:dump-requested": (e: BotEvents["lp:dump-requested"][0]) => {
      db.insertLpDumpRequestedEvent(e).catch(err("lp:dump-requested"));
    },
    "lp:dump-completed": (e: BotEvents["lp:dump-completed"][0]) => {
      db.insertLpDumpCompletedEvent(e).catch(err("lp:dump-completed"));
    },
    "circuit:tripped": (e: BotEvents["circuit:tripped"][0]) => {
      db.insertCircuitTrippedEvent(e).catch(err("circuit:tripped"));
    },
    "circuit:reset": (e: BotEvents["circuit:reset"][0]) => {
      db.insertCircuitResetEvent(e).catch(err("circuit:reset"));
    },
    "market:phase-changed": (e: BotEvents["market:phase-changed"][0]) => {
      db.insertMarketPhaseChangedEvent(e).catch(err("market:phase-changed"));
    },
    "market:removed": (e: BotEvents["market:removed"][0]) => {
      db.insertMarketRemovedEvent(e).catch(err("market:removed"));
    },
    "reward:scan-run": (e: BotEvents["reward:scan-run"][0]) => {
      db.insertScannerRunEvent(e).catch(err("reward:scan-run"));
    },
    "daily:reset": (e: BotEvents["daily:reset"][0]) => {
      db.insertDailyReset(e).catch(err("daily:reset"));
    },
    "tick:spread": (e: BotEvents["tick:spread"][0]) => {
      db.insertTickSpreadEvent(e).catch(err("tick:spread"));
    },
    "tick:risk": (e: BotEvents["tick:risk"][0]) => {
      db.insertTickRiskEvent(e).catch(err("tick:risk"));
    },
    "reward:earnings-fetched": (e: BotEvents["reward:earnings-fetched"][0]) => {
      db.insertRewardEarningsFetchedEvent(e).catch(err("reward:earnings-fetched"));
    },
    "schedule:pre-game-exit": (e: BotEvents["schedule:pre-game-exit"][0]) => {
      db.insertSchedulePreGameExitEvent(e).catch(err("schedule:pre-game-exit"));
    },
    "schedule:event-started": (e: BotEvents["schedule:event-started"][0]) => {
      db.insertScheduleEventStartedEvent(e).catch(err("schedule:event-started"));
    },
  } as const;

  bus.on("midpoint:updated", handlers["midpoint:updated"]);
  bus.on("order:filled", handlers["order:filled"]);
  bus.on("order:placed", handlers["order:placed"]);
  bus.on("order:cancelled", handlers["order:cancelled"]);
  bus.on("lp:spread-calculated", handlers["lp:spread-calculated"]);
  bus.on("lp:dump-requested", handlers["lp:dump-requested"]);
  bus.on("lp:dump-completed", handlers["lp:dump-completed"]);
  bus.on("circuit:tripped", handlers["circuit:tripped"]);
  bus.on("circuit:reset", handlers["circuit:reset"]);
  bus.on("market:phase-changed", handlers["market:phase-changed"]);
  bus.on("market:removed", handlers["market:removed"]);
  bus.on("reward:scan-run", handlers["reward:scan-run"]);
  bus.on("daily:reset", handlers["daily:reset"]);
  bus.on("tick:spread", handlers["tick:spread"]);
  bus.on("tick:risk", handlers["tick:risk"]);
  bus.on("reward:earnings-fetched", handlers["reward:earnings-fetched"]);
  bus.on("schedule:pre-game-exit", handlers["schedule:pre-game-exit"]);
  bus.on("schedule:event-started", handlers["schedule:event-started"]);

  return {
    destroy(): void {
      bus.off("midpoint:updated", handlers["midpoint:updated"]);
      bus.off("order:filled", handlers["order:filled"]);
      bus.off("order:placed", handlers["order:placed"]);
      bus.off("order:cancelled", handlers["order:cancelled"]);
      bus.off("lp:spread-calculated", handlers["lp:spread-calculated"]);
      bus.off("lp:dump-requested", handlers["lp:dump-requested"]);
      bus.off("lp:dump-completed", handlers["lp:dump-completed"]);
      bus.off("circuit:tripped", handlers["circuit:tripped"]);
      bus.off("circuit:reset", handlers["circuit:reset"]);
      bus.off("market:phase-changed", handlers["market:phase-changed"]);
      bus.off("market:removed", handlers["market:removed"]);
      bus.off("reward:scan-run", handlers["reward:scan-run"]);
      bus.off("daily:reset", handlers["daily:reset"]);
      bus.off("tick:spread", handlers["tick:spread"]);
      bus.off("tick:risk", handlers["tick:risk"]);
      bus.off("reward:earnings-fetched", handlers["reward:earnings-fetched"]);
      bus.off("schedule:pre-game-exit", handlers["schedule:pre-game-exit"]);
      bus.off("schedule:event-started", handlers["schedule:event-started"]);
    },
  };
}
