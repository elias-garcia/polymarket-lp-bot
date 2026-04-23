CREATE TABLE "bot_config" (
	"id" serial PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"depth_shield_multiplier" numeric NOT NULL,
	"depth_shield_min_usdc" numeric NOT NULL,
	"max_dump_slippage" numeric NOT NULL,
	"periodic_repost_interval_ms" integer,
	"total_capital" numeric NOT NULL,
	"bypass_min_order_size_check" boolean NOT NULL,
	"order_sizing_tolerance_pct" numeric,
	"poll_interval_ms" integer NOT NULL,
	"fast_scan_interval_ms" integer,
	"min_rate_per_day" numeric NOT NULL,
	"max_active_markets" integer NOT NULL,
	"allowed_tag_slugs" text,
	"skip_markets_starting_within_hours" numeric,
	"absent_scan_tolerance" integer,
	"max_maker_fee_bps" integer,
	"hysteresis_margin_pct" numeric,
	"anomaly_cooldown_ms" integer NOT NULL,
	"anomaly_threshold" numeric NOT NULL,
	"tick_interval_ms" integer NOT NULL,
	"unwind_interval_ms" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bot_control" (
	"id" text PRIMARY KEY DEFAULT 'singleton' NOT NULL,
	"status" text DEFAULT 'stopped' NOT NULL,
	"pending_command" text,
	"active_config_id" integer,
	"last_started_at" timestamp with time zone,
	"last_stopped_at" timestamp with time zone,
	"crash_reason" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "circuit_reset_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "circuit_reset_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "circuit_tripped_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "circuit_tripped_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"reason" text NOT NULL,
	"details" text NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fill_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "fill_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"side" text NOT NULL,
	"price" numeric NOT NULL,
	"filled_size" numeric NOT NULL,
	"transaction_hash" text,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lp_dump_completed_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "lp_dump_completed_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"dump_price" numeric NOT NULL,
	"size" numeric NOT NULL,
	"spread_cost" numeric NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lp_spread_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "lp_spread_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"bid_price" numeric NOT NULL,
	"ask_price" numeric NOT NULL,
	"total_spread" numeric NOT NULL,
	"spread_ratio" numeric NOT NULL,
	"trigger" text NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_configs" (
	"market_id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"yes_token_id" text NOT NULL,
	"no_token_id" text NOT NULL,
	"min_order_size" numeric NOT NULL,
	"rewards_max_spread" numeric NOT NULL,
	"rate_per_day" numeric NOT NULL,
	"competitiveness" numeric DEFAULT '1' NOT NULL,
	"reward_score" numeric DEFAULT '0' NOT NULL,
	"max_position" integer NOT NULL,
	"event_start_time" text,
	"neg_risk" boolean DEFAULT false NOT NULL,
	"neg_risk_market_id" text,
	"maker_fee_rate" integer DEFAULT 0 NOT NULL,
	"bid_vol_24h" numeric DEFAULT '0' NOT NULL,
	"market_share_factor" numeric DEFAULT '0' NOT NULL,
	"composite_score" numeric DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'eligible' NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_phase_log" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "market_phase_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"old_phase" text NOT NULL,
	"new_phase" text NOT NULL,
	"reason" text NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_removed_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "market_removed_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"reason" text NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_runtime_state" (
	"market_id" text PRIMARY KEY NOT NULL,
	"midpoint" numeric DEFAULT '0' NOT NULL,
	"tripped" boolean DEFAULT false NOT NULL,
	"reason" text,
	"tripped_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "midpoint_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "midpoint_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"old_price" numeric NOT NULL,
	"new_price" numeric NOT NULL,
	"best_bid" numeric DEFAULT '0' NOT NULL,
	"best_ask" numeric DEFAULT '0' NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_cancelled_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_cancelled_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"market_id" text NOT NULL,
	"reason" text NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_placed_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_placed_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"side" text NOT NULL,
	"price" numeric NOT NULL,
	"size" numeric NOT NULL,
	"layer" integer NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "position_dumped_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "position_dumped_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"token_id" text NOT NULL,
	"size" numeric NOT NULL,
	"dump_price" numeric NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "position_opened_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "position_opened_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"neg_risk" boolean NOT NULL,
	"maker_fee_rate" numeric NOT NULL,
	"tick_size" numeric NOT NULL,
	"min_order_size" numeric NOT NULL,
	"size" numeric NOT NULL,
	"price" numeric NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reward_earnings" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reward_earnings_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"date" text NOT NULL,
	"rewards_usdc" numeric DEFAULT '0' NOT NULL,
	"rate_per_day" numeric DEFAULT '0' NOT NULL,
	"capital_deployed" numeric DEFAULT '0' NOT NULL,
	"efficiency" numeric DEFAULT '0' NOT NULL,
	"earning_percentage" numeric DEFAULT '0' NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_reward_earnings_market_date" UNIQUE("market_id","date")
);
--> statement-breakpoint
CREATE TABLE "reward_earnings_fetched_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reward_earnings_fetched_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"earned_usdc" numeric NOT NULL,
	"total_earned_epoch" numeric NOT NULL,
	"efficiency" numeric NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scanner_candidates" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "scanner_candidates_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"scanned_at" timestamp with time zone NOT NULL,
	"rank" integer NOT NULL,
	"market_id" text NOT NULL,
	"title" text NOT NULL,
	"rate_per_day" numeric NOT NULL,
	"competitiveness" numeric NOT NULL,
	"reward_score" numeric NOT NULL,
	"rewards_max_spread" numeric NOT NULL,
	"outcome" text NOT NULL,
	"outcome_detail" text,
	"event_start_time" text,
	"min_order_size" integer,
	"volume_24h" numeric DEFAULT '0' NOT NULL,
	"bid_vol_24h" numeric DEFAULT '0' NOT NULL,
	"depth_bid_usdc" numeric DEFAULT '0' NOT NULL,
	"depth_ask_usdc" numeric DEFAULT '0' NOT NULL,
	"queue_ahead_usdc" numeric DEFAULT '0' NOT NULL,
	"fill_risk" numeric DEFAULT '0' NOT NULL,
	"market_share_factor" numeric DEFAULT '0' NOT NULL,
	"expected_daily_reward" numeric DEFAULT '0' NOT NULL,
	"expected_fills_per_day" numeric DEFAULT '0' NOT NULL,
	"dump_cost_per_day" numeric DEFAULT '0' NOT NULL,
	"fee_cost_per_day" numeric DEFAULT '0' NOT NULL,
	"composite_score" numeric DEFAULT '0' NOT NULL,
	"shield_usdc" numeric DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scanner_run_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "scanner_run_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"configs_returned" integer NOT NULL,
	"live_slots_before_run" integer NOT NULL,
	"available_slots" integer NOT NULL,
	"added" text DEFAULT '[]' NOT NULL,
	"removed" text DEFAULT '[]' NOT NULL,
	"updated" text DEFAULT '[]' NOT NULL,
	"no_change" boolean NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"skipped_due_to_capital" integer DEFAULT 0 NOT NULL,
	"capital_to_unlock_next" integer,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedule_event_started_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "schedule_event_started_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"live_mode_enabled" boolean NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedule_pre_game_exit_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "schedule_pre_game_exit_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"event_start_time" timestamp with time zone NOT NULL,
	"minutes_remaining" numeric NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tick_risk_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tick_risk_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"tick_count" integer NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tick_spread_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tick_spread_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"market_id" text NOT NULL,
	"tick_count" integer NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallet_credentials" (
	"id" text PRIMARY KEY DEFAULT 'singleton' NOT NULL,
	"address" text NOT NULL,
	"api_key" text NOT NULL,
	"api_secret" text NOT NULL,
	"api_passphrase" text NOT NULL,
	"clob_url" text DEFAULT 'https://clob.polymarket.com' NOT NULL,
	"signature_type" integer DEFAULT 0 NOT NULL,
	"proxy_address" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_circuit_reset_market" ON "circuit_reset_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_circuit_reset_timestamp" ON "circuit_reset_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_circuit_tripped_market" ON "circuit_tripped_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_circuit_tripped_timestamp" ON "circuit_tripped_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_fill_events_market" ON "fill_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_fill_events_order" ON "fill_events" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "idx_fill_events_timestamp" ON "fill_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_lp_dump_completed_market" ON "lp_dump_completed_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_lp_dump_completed_timestamp" ON "lp_dump_completed_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_lp_spread_events_market" ON "lp_spread_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_market_phase_log_market" ON "market_phase_log" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_market_removed_market" ON "market_removed_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_market_removed_timestamp" ON "market_removed_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_midpoint_events_market" ON "midpoint_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_midpoint_events_timestamp" ON "midpoint_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_order_cancelled_market" ON "order_cancelled_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_order_cancelled_timestamp" ON "order_cancelled_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_order_placed_market" ON "order_placed_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_order_placed_timestamp" ON "order_placed_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_position_dumped_token" ON "position_dumped_events" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "idx_position_dumped_timestamp" ON "position_dumped_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_position_opened_token" ON "position_opened_events" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "idx_position_opened_market" ON "position_opened_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_position_opened_timestamp" ON "position_opened_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_reward_earnings_market_date" ON "reward_earnings" USING btree ("market_id","date");--> statement-breakpoint
CREATE INDEX "idx_reward_earnings_date" ON "reward_earnings" USING btree ("date");--> statement-breakpoint
CREATE INDEX "idx_reward_earnings_fetched_market" ON "reward_earnings_fetched_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_reward_earnings_fetched_timestamp" ON "reward_earnings_fetched_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_scanner_candidates_scanned_at" ON "scanner_candidates" USING btree ("scanned_at");--> statement-breakpoint
CREATE INDEX "idx_scanner_candidates_market" ON "scanner_candidates" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_scanner_run_events_timestamp" ON "scanner_run_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_schedule_event_started_market" ON "schedule_event_started_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_schedule_event_started_timestamp" ON "schedule_event_started_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_schedule_pre_game_exit_market" ON "schedule_pre_game_exit_events" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_schedule_pre_game_exit_timestamp" ON "schedule_pre_game_exit_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_tick_risk_timestamp" ON "tick_risk_events" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "idx_tick_spread_timestamp" ON "tick_spread_events" USING btree ("timestamp");