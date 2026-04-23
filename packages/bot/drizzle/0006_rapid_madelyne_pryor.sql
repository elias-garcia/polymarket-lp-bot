DROP TABLE "circuit_reset_events" CASCADE;--> statement-breakpoint
DROP TABLE "circuit_tripped_events" CASCADE;--> statement-breakpoint
ALTER TABLE "lp_dump_completed_events" ADD COLUMN "transaction_hashes" text[];--> statement-breakpoint
ALTER TABLE "position_dumped_events" ADD COLUMN "order_id" text;--> statement-breakpoint
ALTER TABLE "position_dumped_events" ADD COLUMN "transaction_hashes" text[];--> statement-breakpoint
ALTER TABLE "bot_config" DROP COLUMN "anomaly_cooldown_ms";--> statement-breakpoint
ALTER TABLE "bot_config" DROP COLUMN "anomaly_threshold";--> statement-breakpoint
ALTER TABLE "market_runtime_state" DROP COLUMN "tripped";--> statement-breakpoint
ALTER TABLE "market_runtime_state" DROP COLUMN "reason";--> statement-breakpoint
ALTER TABLE "market_runtime_state" DROP COLUMN "tripped_at";