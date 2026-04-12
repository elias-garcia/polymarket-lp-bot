/**
 * Re-exports the bot's Drizzle schema — single source of truth
 * for all database table definitions across bot and dashboard.
 */
export {
  midpointEvents,
  fillEvents,
  orderPlacedEvents,
  orderCancelledEvents,
  circuitTrippedEvents,
  circuitResetEvents,
  dailyResets,
  marketConfigs,
  marketRuntimeState,
  tickSpreadEvents,
  tickRiskEvents,
  marketPhaseLog,
  rewardEarnings,
  lpSpreadEvents,
  lpDumpRequestedEvents,
  lpDumpCompletedEvents,
  marketRemovedEvents,
  rewardEarningsFetchedEvents,
  schedulePreGameExitEvents,
  scheduleEventStartedEvents,
  scannerRunEvents,
  scannerCandidates,
  walletCredentials,
} from "../../bot/src/db/schema";
