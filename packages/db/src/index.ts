import {
  pgTable,
  text,
  numeric,
  timestamp,
  integer,
  boolean,
  serial,
  index,
} from "drizzle-orm/pg-core";

// ═══════════════════════════════════════════════════════════════════
// Event Tables — one typed table per event
// ═══════════════════════════════════════════════════════════════════

// ─── midpoint:updated ────────────────────────────────────────────

export const midpointEvents = pgTable(
  "midpoint_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    oldPrice: numeric("old_price").notNull(),
    newPrice: numeric("new_price").notNull(),
    bestBid: numeric("best_bid").notNull().default("0"),
    bestAsk: numeric("best_ask").notNull().default("0"),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_midpoint_events_market").on(table.marketId),
    index("idx_midpoint_events_timestamp").on(table.timestamp),
  ],
);

// ─── order:filled ────────────────────────────────────────────────

/**
 * `order_executions` — one row per executed order leg the bot is involved in.
 *
 * Covers every kind of order execution we care to record: passive maker BUY
 * fills (LP entry), passive maker SELL fills (unwind drain), FAK-taker SELL
 * fills (Phase-2 dump), and any future order type. Renamed from the old
 * `fill_events` so the table name matches what it actually stores: the
 * audit trail of every order that produced a CONFIRMED on-chain leg.
 */
export const orderExecutions = pgTable(
  "order_executions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    orderId: text("order_id").notNull(),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    side: text("side").notNull(),
    price: numeric("price").notNull(),
    /** Amount of the order that executed (filled). Kept as `filled_size` for
     *  backwards-compatibility with existing dashboards / queries. */
    filledSize: numeric("filled_size").notNull(),
    /** On-chain tx hash from the WS CONFIRMED event. */
    transactionHash: text("transaction_hash"),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_order_executions_market").on(table.marketId),
    index("idx_order_executions_order").on(table.orderId),
    index("idx_order_executions_timestamp").on(table.timestamp),
  ],
);

/**
 * Backwards-compat alias for code paths that still import `fillEvents`.
 * Prefer the `orderExecutions` name in new code; this re-export lets us
 * land the table rename without a synchronized rename of every caller.
 */
export const fillEvents = orderExecutions;

// ─── order:placed ────────────────────────────────────────────────

export const orderPlacedEvents = pgTable(
  "order_placed_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    orderId: text("order_id").notNull(),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    side: text("side").notNull(),
    price: numeric("price").notNull(),
    size: numeric("size").notNull(),
    layer: integer("layer").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_order_placed_market").on(table.marketId),
    index("idx_order_placed_timestamp").on(table.timestamp),
  ],
);

// ─── order:cancelled ─────────────────────────────────────────────

export const orderCancelledEvents = pgTable(
  "order_cancelled_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    orderId: text("order_id").notNull(),
    marketId: text("market_id").notNull(),
    reason: text("reason").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_order_cancelled_market").on(table.marketId),
    index("idx_order_cancelled_timestamp").on(table.timestamp),
  ],
);

// ═══════════════════════════════════════════════════════════════════
// Market Runtime State — actual state written by bot only
// ═══════════════════════════════════════════════════════════════════

// ─── market_runtime_state ─────────────────────────────────────────

export const marketRuntimeState = pgTable("market_runtime_state", {
  marketId: text("market_id").primaryKey(),
  // LP bot is BUY-only; any acquired YES inventory is dumped immediately via
  // FAK and the market is FILL_TRIPPED, so we do not persist token balances
  // or P&L. Only midpoint is restored across runs.
  midpoint: numeric("midpoint").notNull().default("0"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── tick:spread ─────────────────────────────────────────────────

export const tickSpreadEvents = pgTable(
  "tick_spread_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    tickCount: integer("tick_count").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_tick_spread_timestamp").on(table.timestamp)],
);

// ─── tick:risk ───────────────────────────────────────────────────

export const tickRiskEvents = pgTable(
  "tick_risk_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    tickCount: integer("tick_count").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_tick_risk_timestamp").on(table.timestamp)],
);

// ─── LP: market phase log ─────────────────────────────────────────
// Audit trail of phase transitions (ELIGIBLE → ACTIVE → DISABLED).
// Written by the state store's snapshot trigger on market:phase-changed.

export const marketPhaseLog = pgTable(
  "market_phase_log",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    oldPhase: text("old_phase").notNull(),
    newPhase: text("new_phase").notNull(),
    reason: text("reason").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_market_phase_log_market").on(table.marketId)],
);

// ─── market_configs ───────────────────────────────────────────────
// Persistent record of markets selected for LP quoting.
// Written by the reward scanner; survives restarts.
// status mirrors MarketPhase — bot updates it on every phase transition.

export const marketConfigs = pgTable("market_configs", {
  marketId: text("market_id").primaryKey(),
  title: text("title").notNull(),
  yesTokenId: text("yes_token_id").notNull(),
  noTokenId: text("no_token_id").notNull(),
  minOrderSize: numeric("min_order_size").notNull(),
  rewardsMaxSpread: numeric("rewards_max_spread").notNull(),
  ratePerDay: numeric("rate_per_day").notNull(),
  competitiveness: numeric("competitiveness").notNull().default("1"),
  rewardScore: numeric("reward_score").notNull().default("0"),
  maxPosition: integer("max_position").notNull(),
  eventStartTime: text("event_start_time"),
  /**
   * Polymarket event slug — the URL segment for the public market page:
   *   https://polymarket.com/event/{eventSlug}
   * Populated from the rewards API's `event_slug`. Nullable because
   * pre-existing rows migrated into this column with NULL.
   */
  eventSlug: text("event_slug"),
  /**
   * Human-readable outcome names for the YES and NO legs. For binary
   * markets these are literally 'Yes' / 'No'; for negRisk match markets
   * they're the player/team names ('Antoine Ghibaudo' / 'Andrej Nedic').
   * Stored so the cockpit can show outcome-named labels next to the
   * generic YES/NO without doing title parsing or a sibling-market
   * lookup at render time. NULL for legacy rows.
   *   - outcomeYes: groupItemTitle (negRisk) or 'Yes' (binary).
   *   - outcomeNo:  the OTHER name parsed from the 'X vs Y' title
   *     pattern (negRisk match) or 'No' (binary). Falls back to NULL
   *     when no parse is possible — the UI then drops to YES/NO.
   */
  outcomeYes: text("outcome_yes"),
  outcomeNo: text("outcome_no"),
  negRisk: boolean("neg_risk").notNull().default(false),
  negRiskMarketId: text("neg_risk_market_id"),
  /**
   * Maker fee rate in basis points, from CLOB API `maker_base_fee`.
   * LP reward markets typically have 0. Must match signed order struct.
   */
  makerFeeRate: integer("maker_fee_rate").notNull().default(0),
  /**
   * 12-hour bid-consuming notional in USDC, derived from public trades.
   * The base metric for the YES-side depth-shield and fill-risk scoring.
   * Refreshed every scanner cycle; 0 when unknown (pre-first-scan or legacy rows).
   */
  bidVol24h: numeric("bid_vol_24h").notNull().default("0"),
  /**
   * 12-hour ASK-consuming notional in NO-side USDC, derived from public
   * trades. Mirror of `bidVol24h` for the NO BUY leg under two-sided
   * quoting — it scales the NO-side depth-shield independently of the
   * YES side. Notional is summed in NO prices (1 − YES price), consistent
   * with how the order-manager evaluates the NO leg's shield. Refreshed
   * every scanner cycle; 0 when unknown.
   */
  askVol24h: numeric("ask_vol_24h").notNull().default("0"),
  /**
   * Estimated fraction of the reward pool our capital will capture,
   * based on S(v,s) scoring at the shielded tick. ∈ [0, 1].
   * Refreshed every scanner cycle; 0 when unknown.
   */
  marketShareFactor: numeric("market_share_factor").notNull().default("0"),
  /**
   * Net composite ranking score in USDC/day:
   *   compositeScore = expectedDailyReward − dumpCostPerDay − feeCostPerDay
   * Can be negative for negative-EV markets. Refreshed every scanner cycle.
   */
  compositeScore: numeric("composite_score").notNull().default("0"),
  /** Mirrors MarketPhase. 'disabled' = removed from active set. */
  status: text("status").notNull().default("eligible"),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── LP: lp:spread-calculated ─────────────────────────────────────
// Lightweight log of LP spread events for monitoring and backtesting.

export const lpSpreadEvents = pgTable(
  "lp_spread_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    bidPrice: numeric("bid_price").notNull(),
    askPrice: numeric("ask_price").notNull(),
    totalSpread: numeric("total_spread").notNull(),
    spreadRatio: numeric("spread_ratio").notNull(),
    trigger: text("trigger").notNull(), // "drift" | "depth_change" | "initial"
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_lp_spread_events_market").on(table.marketId)],
);

// ─── LP: lp:dump-requested ────────────────────────────────────────
// Written when a fill is detected and a dump is about to be executed.
// ─── LP: lp:dump-completed ────────────────────────────────────────
// Emitted by the unwind engine after a FAK SELL was actually matched by the
// book. One row per partial match — a stuck position may produce several
// rows over successive unwind ticks as liquidity becomes available.

export const lpDumpCompletedEvents = pgTable(
  "lp_dump_completed_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    dumpPrice: numeric("dump_price").notNull(),
    size: numeric("size").notNull(),
    /** Absolute spread cost = |avgFillPrice - dumpPrice| × size. */
    spreadCost: numeric("spread_cost").notNull(),
    /**
     * On-chain settlement tx hash(es) from the WS MINED message (FAK path)
     * or the WS CONFIRMED message (passive-ASK path). Nullable for pre-
     * migration rows (added in 0005_add_dump_tx_hashes).
     */
    transactionHashes: text("transaction_hashes").array(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_lp_dump_completed_market").on(table.marketId),
    index("idx_lp_dump_completed_timestamp").on(table.timestamp),
  ],
);

// ─── Position: position:opened ────────────────────────────────────
// Emitted by the fill-handler whenever one of our resting BUY orders is
// matched. Grows `state.openPositions[tokenId]` by `size`. The dashboard /
// auditor can reconstruct the full position history from this table.

export const positionOpenedEvents = pgTable(
  "position_opened_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    negRisk: boolean("neg_risk").notNull(),
    makerFeeRate: numeric("maker_fee_rate").notNull(),
    tickSize: numeric("tick_size").notNull(),
    minOrderSize: numeric("min_order_size").notNull(),
    size: numeric("size").notNull(),
    price: numeric("price").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_position_opened_token").on(table.tokenId),
    index("idx_position_opened_market").on(table.marketId),
    index("idx_position_opened_timestamp").on(table.timestamp),
  ],
);

// ─── Position: position:dumped ────────────────────────────────────
// Emitted by the unwind engine after a FAK SELL was actually matched.
// Shrinks `state.openPositions[tokenId]` by `size`. Paired 1:1 with
// lp_dump_completed_events rows — separate table so the position's
// state-mutation audit trail stays clean of market-level metadata.

export const positionDumpedEvents = pgTable(
  "position_dumped_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    /**
     * The order ID that executed the dump. For FAK (taker) dumps this is the
     * unwind-engine's market-order ID; for passive-ASK (maker) fills, this is
     * the resting order ID. Pairs with `lp_dump_completed_events` rows via
     * (tokenId, timestamp) and gives a direct join to `fill_events` /
     * `order_placed_events` / `order_cancelled_events`. Nullable for
     * pre-migration rows (added in 0005_add_dump_tx_hashes).
     */
    orderId: text("order_id"),
    tokenId: text("token_id").notNull(),
    size: numeric("size").notNull(),
    dumpPrice: numeric("dump_price").notNull(),
    /**
     * On-chain settlement tx hash(es). Nullable for pre-migration rows
     * (added in 0005_add_dump_tx_hashes).
     */
    transactionHashes: text("transaction_hashes").array(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_position_dumped_token").on(table.tokenId),
    index("idx_position_dumped_timestamp").on(table.timestamp),
  ],
);

// ─── market:removed ───────────────────────────────────────────────
// Written when a market is evicted — by the reward scanner, event-schedule
// engine (midpoint out of safe range), or any other engine. Useful for
// auditing why a market stopped quoting.

export const marketRemovedEvents = pgTable(
  "market_removed_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    reason: text("reason").notNull(), // MarketRemovedReason — slow-scan rotations OR fast-scan safety evictions (mirrors SkippedMarket.reason)
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_market_removed_market").on(table.marketId),
    index("idx_market_removed_timestamp").on(table.timestamp),
  ],
);

// ─── reward:scan-run ──────────────────────────────────────────────
// Written on every reward scanner run — including no-change runs.
// Answers "why did the scanner pick market X?" and "why was Y dropped?"
// Added/removed/updated markets are stored as JSON for compact querying.

export const scannerRunEvents = pgTable(
  "scanner_run_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    configsReturned: integer("configs_returned").notNull(),
    liveSlotsBeforeRun: integer("live_slots_before_run").notNull(),
    availableSlots: integer("available_slots").notNull(),
    /** JSON array of {marketId, title, rewardScore, ratePerDay, competitiveness, rewardsMaxSpread} */
    added: text("added").notNull().default("[]"),
    /** JSON array of marketId strings */
    removed: text("removed").notNull().default("[]"),
    /** JSON array of {marketId, ratePerDay, competitiveness, rewardsMaxSpread} */
    updated: text("updated").notNull().default("[]"),
    noChange: boolean("no_change").notNull(),
    /** Total markets skipped during CLOB enrichment (all reasons). */
    skippedCount: integer("skipped_count").notNull().default(0),
    /** Markets skipped specifically because capitalPerMarket < minOrderSize. */
    skippedDueToCapital: integer("skipped_due_to_capital").notNull().default(0),
    /** Min capitalPerMarket needed to unlock the next-best capital-skipped market (null = none skipped). */
    capitalToUnlockNext: integer("capital_to_unlock_next"),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_scanner_run_events_timestamp").on(table.timestamp)],
);

// ─── schedule:pre-game-exit ───────────────────────────────────────
// Written when the event schedule engine fires the pre-game exit signal.
// Critical for debugging exit timing — confirms the bot pulled orders
// before live-event adverse selection could hit.

export const schedulePreGameExitEvents = pgTable(
  "schedule_pre_game_exit_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    eventStartTime: timestamp("event_start_time", { withTimezone: true }).notNull(),
    minutesRemaining: numeric("minutes_remaining").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_schedule_pre_game_exit_market").on(table.marketId),
    index("idx_schedule_pre_game_exit_timestamp").on(table.timestamp),
  ],
);

// ─── schedule:event-started ───────────────────────────────────────
// Written when the event schedule engine detects the event has started.
// Records whether live mode was engaged so you can audit live-mode decisions.

export const scheduleEventStartedEvents = pgTable(
  "schedule_event_started_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    marketId: text("market_id").notNull(),
    liveModeEnabled: boolean("live_mode_enabled").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_schedule_event_started_market").on(table.marketId),
    index("idx_schedule_event_started_timestamp").on(table.timestamp),
  ],
);

// ─── scanner_candidates ───────────────────────────────────────────
// Written at the end of every reward scanner run.
// One row per candidate market (valid + skipped), grouped by scanned_at.
// The dashboard queries WHERE scanned_at = MAX(scanned_at) to show the
// latest scan batch as a ranked debug table.

export const scannerCandidates = pgTable(
  "scanner_candidates",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    /** Batch grouping key — all rows from one scan share the same timestamp. */
    scannedAt: timestamp("scanned_at", { withTimezone: true }).notNull(),
    /** 1-based rank within this scan batch (sorted by rewardScore DESC). */
    rank: integer("rank").notNull(),
    marketId: text("market_id").notNull(),
    title: text("title").notNull(),
    ratePerDay: numeric("rate_per_day").notNull(),
    competitiveness: numeric("competitiveness").notNull(),
    rewardScore: numeric("reward_score").notNull(),
    rewardsMaxSpread: numeric("rewards_max_spread").notNull(),
    /**
     * What happened to this candidate in the scan:
     *   activated | already_active | updated | slots_full
     *   skipped_capital_too_low | skipped_starts_too_soon
     *   skipped_no_event_schedule | skipped_shield_unsatisfiable
     *   skipped_midpoint_out_of_range
     *   skipped_thin_dump_book | skipped_clob_failed | skipped_token_ids
     *   skipped_incomplete_volume_data
     */
    outcome: text("outcome").notNull(),
    /** Optional detail string (e.g. "min=$12 need=$50" for capital_too_low). */
    outcomeDetail: text("outcome_detail"),
    /** ISO 8601 event start time, if known (null for skipped markets or no-schedule markets). */
    eventStartTime: text("event_start_time"),
    /**
     * Polymarket event slug — the URL segment for the public market page:
     *   https://polymarket.com/event/{eventSlug}
     * Persisted on scanner_candidates (not just market_configs) so the
     * dashboard can render a working hyperlink for SKIPPED rows too. Before
     * this column existed, the dashboard LEFT-JOINed against market_configs
     * for the slug, which silently dropped to NULL for everything that
     * never made it into the active set — every skipped market lost its
     * link. Nullable because pre-existing rows pre-date the column and
     * because some markets genuinely have no slug.
     */
    eventSlug: text("event_slug"),
    /** Minimum order size in tokens required to earn rewards (from rewards_min_size). */
    minOrderSize: integer("min_order_size"),
    /** 24-hour USDC trading volume from rewards API (two-sided; diagnostic only). */
    volume24h: numeric("volume_24h").notNull().default("0"),
    // Nullable metrics below: rows where preFilter rejected the market before
    // the /trades fetch have no trade history, so every trade-derived metric
    // is genuinely unknown, not zero. Persisting NULL lets the UI distinguish
    // "we didn't look" from "we looked and it was zero".
    /**
     * 12-hour bid-consuming notional in USDC, derived from public trades.
     * Threatens a resting YES BUY (taker SELL on YES + complementary NO BUY).
     * NULL when unknown.
     */
    bidVol24h: numeric("bid_vol_24h"),
    /**
     * 12-hour ASK-consuming notional in NO-side USDC. Threatens a resting
     * NO BUY (taker SELL on NO + complementary YES BUY). Surfaced
     * separately so heavily-skewed markets (where only one side has flow)
     * are visible at a glance in the dashboard. NULL when unknown.
     */
    askVol24h: numeric("ask_vol_24h"),
    /** USDC depth at best bid level. NULL when unknown. */
    depthBidUsdc: numeric("depth_bid_usdc"),
    /** USDC depth at best ask level. NULL when unknown. */
    depthAskUsdc: numeric("depth_ask_usdc"),
    /**
     * USDC queued strictly ahead of our order at the shielded placement tick.
     * The FIFO protection our order actually sits behind — denominator of
     * fillRisk. Computed after stripping the bot's own resting BUY (if any).
     * NULL when unknown.
     */
    queueAheadUsdc: numeric("queue_ahead_usdc"),
    /**
     * Mirror of queueAheadUsdc for the NO BUY leg, in NO-side USDC.
     * Computed on the mirrored book using the NO-side shield. Lets the
     * dashboard show NO-leg FIFO protection alongside the YES leg.
     * NULL when unknown.
     */
    noQueueAheadUsdc: numeric("no_queue_ahead_usdc"),
    /**
     * Fill risk in queue-eats/hour, computed from the bid-consuming
     * notional of paginated public trades over the last 24 h. 1 queue-eat/h
     * ≈ 1 fill/h. Drives the expected-fills-per-day calculation.
     * NULL when unknown.
     */
    fillRisk: numeric("fill_risk"),
    /**
     * Estimated fraction of the rewards pool our capital captures.
     * Computed via the S(v,s) = ((v-s)/v)² scoring formula:
     *   marketShareFactor = our_Q / (existing_Q + our_Q)
     * where Q values are score-weighted token sizes across all bid levels in zone.
     * NULL when unknown.
     */
    marketShareFactor: numeric("market_share_factor"),
    /** Expected daily LP reward in USDC: ratePerDay × marketShareFactor. NULL when unknown. */
    expectedDailyReward: numeric("expected_daily_reward"),
    /** Expected fills per day: 24 × fillRisk. NULL when unknown. */
    expectedFillsPerDay: numeric("expected_fills_per_day"),
    /** Expected daily USD dump-slippage cost: fills × capital × stopLossThreshold. NULL when unknown. */
    dumpCostPerDay: numeric("dump_cost_per_day"),
    /** Expected daily USD maker-fee cost: fills × capital × (makerFeeRate / 10_000). NULL when unknown. */
    feeCostPerDay: numeric("fee_cost_per_day"),
    /** Composite score in USDC/day: expectedDailyReward − dumpCostPerDay − feeCostPerDay. May be negative. NULL when unknown. */
    compositeScore: numeric("composite_score"),
    /**
     * YES-leg depth shield threshold in YES USDC — the bot-computed value of
     * `max(bidVol24h × depthShieldMultiplier, depthShieldMinUsdc)`.
     * Stored here so the dashboard can display the correct value without
     * needing to know the bot's config (which is not available to the dashboard process).
     * NULL when unknown.
     */
    shieldUsdc: numeric("shield_usdc"),
    /**
     * NO-leg depth shield threshold in NO USDC — mirror of `shieldUsdc`,
     * sized off `askVol24h × depthShieldMultiplier`. Stored separately
     * because the same physical level prices very differently in YES vs NO
     * USDC space, so a single shared shield diverges from the runtime
     * placement on every asymmetric market. NULL when unknown.
     */
    shieldUsdcNo: numeric("shield_usdc_no"),
    /**
     * For `shield_unsatisfiable` skips: which leg(s) failed the in-zone
     * depth walk ("bid" = YES BUY, "ask" = NO BUY, "both"). NULL for
     * non-shield skip outcomes. Lets the dashboard surface the specific
     * cause without re-deriving from raw depth/shield columns.
     */
    shieldFailedSide: text("shield_failed_side"),
    /**
     * For `thin_dump_book` skips: which leg's dump book is too thin to
     * safely exit a fill within `stopLossThreshold`. Same union as
     * `shieldFailedSide` ("bid" = YES leg, "ask" = NO leg, "both") so the
     * dashboard can route both per-leg failure types through one badge
     * style. NULL for non-dump-book outcomes.
     */
    dumpBookFailedSide: text("dump_book_failed_side"),
  },
  (table) => [
    index("idx_scanner_candidates_scanned_at").on(table.scannedAt),
    index("idx_scanner_candidates_market").on(table.marketId),
  ],
);

// ─── Bot config (versioned, dashboard-editable) ───────────────────────────
//
// One row per save. The bot reads the latest row on startup
// (SELECT … ORDER BY created_at DESC LIMIT 1). If the table is empty the bot
// falls back to the hardcoded defaults in src/config.ts.
//
// Only tunable strategy parameters live here — infrastructure fields (API URLs,
// chain addresses) are intentionally excluded; changing them requires a code
// deploy, not a dashboard edit.

export const botConfig = pgTable("bot_config", {
  id: serial("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),

  // ── LP Strategy ──────────────────────────────────────────────────
  depthShieldMultiplier: numeric("depth_shield_multiplier").notNull(),
  depthShieldMinUsdc: numeric("depth_shield_min_usdc").notNull(),
  /**
   * Tolerance applied to the strict shield at gate/placement sites only.
   * Domain [0, 1). Null → fall back to the hardcoded default (0.20 in
   * src/config.ts). 0 disables the relaxation; 0.20 admits markets at 80%
   * of strict shield.
   */
  depthShieldTolerancePct: numeric("depth_shield_tolerance_pct"),
  // DB column preserved as `max_dump_slippage` to avoid a migration; the JS
  // field is renamed to `stopLossThreshold` because the value gates a stop-loss
  // escalation (bestBid < fillPrice × (1 − threshold) forces FAK), not the
  // slippage of any single order.
  stopLossThreshold: numeric("max_dump_slippage").notNull(),
  /**
   * Periodic cancel-and-repost interval in milliseconds.
   * Null → use hardcoded default (30_000).
   * 0    → feature disabled (no periodic repost).
   * >0   → cancel + re-place every N ms, per market, offset by a
   *        deterministic [1, intervalSec-1] second slot.
   */
  periodicRepostIntervalMs: integer("periodic_repost_interval_ms"),

  // ── Order Sizing ─────────────────────────────────────────────────
  totalCapital: numeric("total_capital").notNull(),
  bypassMinOrderSizeCheck: boolean("bypass_min_order_size_check").notNull(),
  /** Null → use default (0.10). */
  orderSizingTolerancePct: numeric("order_sizing_tolerance_pct"),

  // ── Reward Scanner ───────────────────────────────────────────────
  pollIntervalMs: integer("poll_interval_ms").notNull(),
  fastScanIntervalMs: integer("fast_scan_interval_ms"),
  minRatePerDay: numeric("min_rate_per_day").notNull(),
  maxActiveMarkets: integer("max_active_markets").notNull(),
  /** JSON array of tag slug strings, e.g. ["sports","esports"]. Null = no filter. */
  allowedTagSlugs: text("allowed_tag_slugs"),
  /**
   * Scanner category gate: "sports" applies the hardcoded sportsTagSlugs
   * filter, "all" skips the filter and queries every reward-eligible market.
   * Null → fall back to the hardcoded default ("sports"). Stored as text
   * (no enum) so adding a future mode doesn't require a migration; runtime
   * validation in config-loader rejects unknown values at boot.
   */
  scannerMode: text("scanner_mode"),
  skipMarketsStartingWithinHours: numeric("skip_markets_starting_within_hours"),
  absentScanTolerance: integer("absent_scan_tolerance"),
  maxMakerFeeBps: integer("max_maker_fee_bps"),
  hysteresisMarginPct: numeric("hysteresis_margin_pct"),

  // ── Timing ───────────────────────────────────────────────────────
  tickIntervalMs: integer("tick_interval_ms").notNull(),
  unwindIntervalMs: integer("unwind_interval_ms").notNull(),

  // ── Operating mode ───────────────────────────────────────────────
  /**
   * Top-level operating mode for the bot.
   *
   *   • "normal"      — full LP behaviour: scanner discovers markets, order
   *                     manager places + maintains quotes, unwind engine
   *                     drains any acquired positions.
   *   • "unwind_only" — quoting is OFF. The reward scanner, LP spread, and
   *                     order manager engines are NOT started, so no new
   *                     quotes are ever placed. The unwind engine and the
   *                     orphan reconciler still run, so any open position
   *                     drains to exit and any LP orders left on CLOB get
   *                     cancelled as orphans. Use this to "wind down" the
   *                     bot without stopping it.
   *
   * Stored as text (no enum) so adding a future mode doesn't require a
   * migration. Runtime validation in config-loader rejects unknown values
   * at boot. Null → fall back to the hardcoded default ("normal").
   */
  operatingMode: text("operating_mode"),

  // ── Unwind engine ────────────────────────────────────────────────
  /**
   * DEPRECATED — column retained to avoid a migration, but no longer read
   * by the bot. The Phase-1 → Phase-2 timeout is now derived from
   * `rewardScanner.skipMarketsStartingWithinHours` at startup so "stop
   * quoting" and "force unwind" use the same volatility-onset window.
   */
  _deprecatedPassiveUnwindTimeoutMs: integer("passive_unwind_timeout_ms"),
  /**
   * Pre-event FAK threshold in hours. When the unwind engine is holding a
   * position and `now ≥ eventStart − threshold`, it abandons the passive
   * ASK leg and FAKs the bid book. Independent of
   * `skipMarketsStartingWithinHours` — that one gates new entries; this
   * one gates exits. Null → fall back to the hardcoded default (8).
   */
  preEventFakThresholdHours: numeric("pre_event_fak_threshold_hours"),
  /**
   * Slippage allowance BELOW the stop-loss trigger, used by Phase-2 FAK
   * limit pricing:
   *   FAK limit = fillPrice × (1 − stopLossThreshold − maxDumpSlippage)
   * Combined with stopLossThreshold this is the maximum acceptable
   * loss per token sold on adverse moves. Bot validateConfig caps the
   * sum below 0.5 so a misconfigured pair fails at boot rather than
   * producing a non-positive FAK limit price the exchange rejects.
   * Null → fall back to the bot's hardcoded default (0.05).
   */
  maxDumpSlippage: numeric("unwind_max_dump_slippage"),
});

// ─── Bot control (supervisor singleton) ──────────────────────────────────
//
// One row (id = 'singleton') written by the supervisor, read by both the
// supervisor and the dashboard. The supervisor is the ONLY writer of `status`;
// the dashboard is the ONLY writer of `pendingCommand`.

export const botControl = pgTable("bot_control", {
  id: text("id").primaryKey().default("singleton"),
  /**
   * Current process state as known to the supervisor.
   * running | paused | restarting | crashed | stopped
   */
  status: text("status").notNull().default("stopped"),
  /**
   * Command written by the dashboard, cleared by the supervisor after acting.
   * null | pause | resume | restart
   */
  pendingCommand: text("pending_command"),
  /** FK to bot_config.id — which config the bot is currently running. */
  activeConfigId: integer("active_config_id"),
  lastStartedAt: timestamp("last_started_at", { withTimezone: true }),
  lastStoppedAt: timestamp("last_stopped_at", { withTimezone: true }),
  /** Populated when status = 'crashed'. Null otherwise. */
  crashReason: text("crash_reason"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

// ─── Wallet credentials ───────────────────────────────────────────────────
//
// Single-row table. The bot upserts this on every startup after deriving L2
// credentials from the private key. The dashboard reads from here so the four
// POLY_* env vars (POLY_ADDRESS, POLY_API_KEY, POLY_API_SECRET,
// POLY_API_PASSPHRASE) no longer need to be set in the dashboard environment.
//
// "id" is always the constant string "singleton" — there is exactly one wallet
// per bot instance and therefore one row.

export const walletCredentials = pgTable("wallet_credentials", {
  id: text("id").primaryKey().default("singleton"),
  /** Ethereum wallet address (0x-prefixed). Matches POLY_ADDRESS in CLOB auth headers. */
  address: text("address").notNull(),
  /** Derived L2 API key. */
  apiKey: text("api_key").notNull(),
  /** Derived L2 API secret. */
  apiSecret: text("api_secret").notNull(),
  /** Derived L2 API passphrase. */
  apiPassphrase: text("api_passphrase").notNull(),
  /** CLOB base URL, defaults to https://clob.polymarket.com */
  clobUrl: text("clob_url").notNull().default("https://clob.polymarket.com"),
  /**
   * Polymarket signature type for POLY_SIGNATURE_TYPE header.
   * 0 = EOA (plain private key), 1 = Magic proxy, 2 = Gnosis Safe proxy.
   * Determined by the chain adapter on bot startup.
   */
  signatureType: integer("signature_type").notNull().default(0),
  /**
   * Gnosis Safe proxy wallet address (0x-prefixed), if PROXY_WALLET_ADDRESS is set.
   * Rewards are credited to the proxy address — the rewards endpoint requires this
   * address in POLY_ADDRESS when signatureType = 2 (Safe mode).
   * Null for plain EOA wallets (signatureType = 0).
   */
  proxyAddress: text("proxy_address"),
  /** When these credentials were last written by the bot. */
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});
