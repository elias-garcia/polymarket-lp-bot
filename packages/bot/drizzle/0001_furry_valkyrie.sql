ALTER TABLE "market_configs" ADD COLUMN "ask_vol_12h" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ADD COLUMN "ask_vol_12h" numeric;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ADD COLUMN "no_queue_ahead_usdc" numeric;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ADD COLUMN "shield_usdc_no" numeric;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ADD COLUMN "shield_failed_side" text;