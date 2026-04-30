ALTER TABLE "market_configs" ADD COLUMN "yes_share_factor" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "market_configs" ADD COLUMN "no_share_factor" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ADD COLUMN "yes_share_factor" numeric;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ADD COLUMN "no_share_factor" numeric;