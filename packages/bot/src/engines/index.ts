/**
 * Engine interface — all engines implement this contract.
 * Start/stop is called by the bootstrap in the correct order.
 */
export type Engine = {
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Optional lifecycle hook called once after ALL engines have started
   * and registered their bus listeners. Use this for work that emits
   * events which downstream engines need to receive (e.g. the spread
   * engine's startup sweep emits lp:spread-calculated, which the order
   * manager must be listening for).
   */
  onReady?(): void;
};

// ─── Engine Exports ───────────────────────────────────────────────────
// New LP-specific engines
export { createLpSpreadEngine } from "./lp-spread-engine";
export { createRewardScannerEngine } from "./reward-scanner-engine";
export { createEventScheduleEngine } from "./event-schedule-engine";
export { createRewardTrackerEngine } from "./reward-tracker-engine";

// LP-adapted versions of MM bot engines
export { createOrderManagerEngine } from "./order-manager-engine";
export { createFillHandlerEngine } from "./fill-handler-engine";
export { createUnwindEngine } from "./unwind-engine";

// Reused as-is from MM bot (copy these files from polymarket-mm-bot):
export { createDataFeedEngine, type DataFeedEngine, type BookSide } from "./data-feed-engine";
export { createSnapshotEngine } from "./snapshot-engine";
export { createCircuitBreakerEngine } from "./circuit-breaker-engine";
export { createTickEngine } from "./tick-engine";
