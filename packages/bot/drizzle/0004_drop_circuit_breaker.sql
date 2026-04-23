-- Drop circuit-breaker / anomaly-detection artefacts.
--
-- Per-market anomaly detection was dead weight: FILL_TRIPPED always wins the
-- race against anomaly trips, so the breaker never fired in practice. The
-- midpoint safe-range gate was preserved and moved to event-schedule-engine.
--
-- This migration drops:
--   • circuit_tripped_events / circuit_reset_events tables
--   • bot_config.anomaly_cooldown_ms / anomaly_threshold columns
--   • market_runtime_state.tripped / reason / tripped_at columns

DROP TABLE IF EXISTS "circuit_tripped_events";
DROP TABLE IF EXISTS "circuit_reset_events";

ALTER TABLE "bot_config" DROP COLUMN IF EXISTS "anomaly_cooldown_ms";
ALTER TABLE "bot_config" DROP COLUMN IF EXISTS "anomaly_threshold";

ALTER TABLE "market_runtime_state" DROP COLUMN IF EXISTS "tripped";
ALTER TABLE "market_runtime_state" DROP COLUMN IF EXISTS "reason";
ALTER TABLE "market_runtime_state" DROP COLUMN IF EXISTS "tripped_at";
