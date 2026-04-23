ALTER TABLE "scanner_candidates" ALTER COLUMN "bid_vol_12h" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "bid_vol_12h" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "depth_bid_usdc" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "depth_bid_usdc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "depth_ask_usdc" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "depth_ask_usdc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "queue_ahead_usdc" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "queue_ahead_usdc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "fill_risk" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "fill_risk" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "market_share_factor" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "market_share_factor" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "expected_daily_reward" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "expected_daily_reward" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "expected_fills_per_day" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "expected_fills_per_day" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "dump_cost_per_day" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "dump_cost_per_day" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "fee_cost_per_day" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "fee_cost_per_day" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "composite_score" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "composite_score" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "shield_usdc" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scanner_candidates" ALTER COLUMN "shield_usdc" DROP NOT NULL;