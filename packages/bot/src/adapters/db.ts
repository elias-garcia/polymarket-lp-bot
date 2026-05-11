import { drizzle } from "drizzle-orm/postgres-js";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import * as schema from "../db/schema";
import type { MarketState, MarketPhase } from "../domain/state";
import type { LpMarketConfig } from "../domain/config";
import type { OpenPosition } from "../domain/position";
import type {
  MidpointUpdatedEvent,
  OrderFilledEvent,
  OrderPlacedEvent,
  OrderCancelledEvent,
  LpSpreadCalculatedEvent,
  LpDumpCompletedEvent,
  PositionOpenedEvent,
  PositionDumpedEvent,
  MarketFillTrippedEvent,
  MarketPhaseChangedEvent,
  MarketRemovedEvent,
  ScannerRunEvent,
  TickSpreadEvent,
  TickRiskEvent,
} from "../domain/events";

export type Database = ReturnType<typeof drizzle<typeof schema>>;

// ─── Internal validators ──────────────────────────────────────────

// Validates a DB status string into the MarketPhase union without a cast.
// Unknown values (e.g. from a previous schema) fall back to ELIGIBLE.
const marketPhaseSchema = z.enum([
  "ELIGIBLE",
  "ACTIVE",
  "FILL_TRIPPED",
  "DISABLED",
]);

function parsePhase(raw: string | null): MarketPhase {
  const result = marketPhaseSchema.safeParse(raw);
  return result.success ? result.data : "ELIGIBLE";
}

/**
 * Map a `market_configs` row to the in-memory `PersistedMarketConfig` shape
 * the reconciler/state expects. Shared by `loadMarketConfigs` (the regular
 * boot path that filters out DISABLED markets) and `loadMarketConfigsByIds`
 * (the targeted lookup that hydrates DISABLED rows for orphan positions).
 */
type MarketConfigRow = typeof schema.marketConfigs.$inferSelect;

function rowToPersistedMarketConfig(row: MarketConfigRow): PersistedMarketConfig {
  const base = {
    title: row.title,
    marketId: row.marketId as `0x${string}`,
    yesTokenId: row.yesTokenId,
    noTokenId: row.noTokenId,
    tickSize: 0.01, // not persisted — corrected on first scanner refresh via reduceMarketsRefreshed
    minOrderSize: Number(row.minOrderSize),
    clobMinOrderSize: 5, // not persisted — refreshed on first CLOB market fetch
    rewardsMaxSpread: Number(row.rewardsMaxSpread),
    ratePerDay: Number(row.ratePerDay),
    competitiveness: Number(row.competitiveness),
    maxPosition: row.maxPosition,
    eventStartTime: row.eventStartTime ?? null,
    eventSlug: row.eventSlug ?? null,
    outcomeYes: row.outcomeYes ?? null,
    outcomeNo: row.outcomeNo ?? null,
    makerFeeRate: row.makerFeeRate ?? 0,
    volume24h: 0, // two-sided, diagnostic only — not persisted
    bidVol24h: Number(row.bidVol24h ?? 0),
    askVol24h: Number(row.askVol24h ?? 0),
    depthBidUsdc: 0, // live book state — refreshed on next tick
    depthAskUsdc: 0,
    queueAheadUsdc: 0,
    noQueueAheadUsdc: 0, // mirror — refreshed on next tick
    fillRisk: 0, // derived from live trades — refreshed on next scan
    marketShareFactor: Number(row.marketShareFactor ?? 0),
    expectedDailyReward: 0, // derived — recomputed on next scan
    expectedFillsPerDay: 0,
    dumpCostPerDay: 0,
    feeCostPerDay: 0,
    compositeScore: Number(row.compositeScore ?? row.rewardScore),
    shieldUsdc: 0, // derived from bidVol24h — recomputed on next tick
    shieldUsdcNo: 0, // derived from askVol24h — recomputed on next tick
    allocatedCapital: 0, // runtime-only — NOT stored in DB.
    // Zero here is intentional: on boot the order manager reads 0,
    // computes buySize = floor(0 / price) = 0, and produces no desired
    // orders. restingOrdersMatch([], []) → no spurious cancellations.
    // The scanner stamps the real value (totalCapital / desired.length)
    // on its first run before any orders are placed.
    status: parsePhase(row.status),
    rewardScore: Number(row.rewardScore),
  };

  if (row.negRisk && row.negRiskMarketId !== null) {
    return { ...base, negRisk: true, negRiskMarketID: row.negRiskMarketId };
  }
  return { ...base, negRisk: false };
}

// ─── Types ───────────────────────────────────────────────────────

/**
 * Market config as loaded from the DB.
 * Includes the current phase status so the reconciler can restore phases.
 */
export type PersistedMarketConfig = LpMarketConfig & {
  status: MarketPhase;
  rewardScore: number;
};

/**
 * A single versioned bot-config row as returned from the DB.
 * Numeric columns come back as strings from postgres — callers must parse.
 */
export type BotConfigRow = {
  id: number;
  createdAt: Date;
  depthShieldMultiplier: string;
  depthShieldMinUsdc: string;
  /**
   * Tolerance applied to the strict shield at gate sites.
   * null → fall back to the hardcoded default; 0 → disable relaxation;
   * (0, 1) → admit at (1 − tolerance) × shield.
   */
  depthShieldTolerancePct: string | null;
  stopLossThreshold: string;
  totalCapital: string;
  bypassMinOrderSizeCheck: boolean;
  orderSizingTolerancePct: string | null;
  pollIntervalMs: number;
  fastScanIntervalMs: number | null;
  minRatePerDay: string;
  maxActiveMarkets: number;
  /** Raw JSON string (array of tag slugs) or null. */
  allowedTagSlugs: string | null;
  /**
   * Scanner category gate: "sports" or "all". Null → fall back to default.
   * Validated at boot by config-loader (rejects unknown strings).
   */
  scannerMode: string | null;
  skipMarketsStartingWithinHours: string | null;
  absentScanTolerance: number | null;
  hysteresisMarginPct: string | null;
  tickIntervalMs: number;
  unwindIntervalMs: number;
  /**
   * Periodic cancel-and-repost interval in milliseconds.
   * null → use hardcoded default; 0 → feature disabled; >0 → repost every N ms.
   */
  periodicRepostIntervalMs: number | null;
  /**
   * Pre-event FAK threshold in hours for the unwind engine.
   * null → use hardcoded default (`unwind.preEventFakThresholdHours` from src/config.ts).
   * <= 0 → disable the pre-event FAK gate entirely (Phase 2 fires only on
   * stop-loss / market-removed / shutdown).
   */
  preEventFakThresholdHours: string | null;
  /**
   * Slippage allowance below the stop-loss trigger. Drives the Phase-2
   * FAK limit: fillPrice × (1 − stopLossThreshold − maxDumpSlippage).
   * null → fall back to the bot's hardcoded default
   * (`unwind.maxDumpSlippage` from src/config.ts, currently 0.05).
   * Bot validateConfig caps the COMBINED `stopLossThreshold + maxDumpSlippage`
   * strictly below 0.5 — boot fails fast on a misconfigured pair.
   */
  maxDumpSlippage: string | null;
  /**
   * Top-level operating mode: "normal" | "unwind_only".
   * Null → fall back to the hardcoded default ("normal"). Validated at boot
   * by config-loader (rejects unknown strings). In "unwind_only" the reward
   * scanner, LP spread, and order manager engines are not started, so no
   * new quotes are placed; the unwind engine and orphan reconciler still
   * run, so existing positions drain and leftover LP orders get cancelled.
   */
  operatingMode: string | null;
};

/** Values required to insert a new bot-config row. */
export type BotConfigInsert = Omit<BotConfigRow, "id" | "createdAt">;

export type BotControlStatus = "running" | "paused" | "restarting" | "crashed" | "stopped";
export type BotControlCommand = "pause" | "resume" | "restart";

/** The singleton bot_control row. */
export type BotControlRow = {
  id: string;
  status: BotControlStatus;
  pendingCommand: BotControlCommand | null;
  activeConfigId: number | null;
  lastStartedAt: Date | null;
  lastStoppedAt: Date | null;
  crashReason: string | null;
  updatedAt: Date;
};

/** Runtime state snapshot — one row per market, written by the bot. */
export type PersistedRuntimeState = Readonly<{
  midpoint: number;
}>;

// ─── Adapter ─────────────────────────────────────────────────────

export type DbAdapter = {
  // ── Market config (desired state — scanner-managed) ───────────

  /**
   * Load all persisted market configs (excludes 'disabled' markets).
   * Used by the reconciler on startup to restore the active market set.
   */
  loadMarketConfigs(): Promise<PersistedMarketConfig[]>;

  /**
   * Targeted load for the boot-time orphan-position fix-up: resolves a
   * specific set of marketIds regardless of `status`. Returns rows that
   * `loadMarketConfigs` would skip because they're DISABLED.
   */
  loadMarketConfigsByIds(ids: ReadonlyArray<string>): Promise<PersistedMarketConfig[]>;

  /**
   * Upsert a market config row.
   * Called by the reward scanner when adding or updating a market.
   */
  upsertMarketConfig(
    config: LpMarketConfig,
    status: MarketPhase,
    rewardScore: number,
  ): Promise<void>;

  /**
   * Update only the status column of a market config row.
   * Called on every market:phase-changed event.
   */
  updateMarketConfigStatus(marketId: string, status: MarketPhase): Promise<void>;

  /**
   * Set every ACTIVE / ELIGIBLE market config row to DISABLED in a single
   * query. FILL_TRIPPED rows are preserved — they hold open inventory that
   * the unwind engine still needs to drain, and wiping them would orphan
   * the position (unwind engine reads state.openPositions, which is
   * rebuilt from position_opened − position_dumped on the same restart).
   *
   * Called at startup so the reward scanner always begins with a clean
   * slate for the ACTIVE set — no stale rows from the previous session
   * will appear in the cockpit — while still surfacing unwinding
   * positions in the Unwinding section of the cockpit.
   */
  disableAllMarkets(): Promise<void>;

  /**
   * Rebuild open positions from the persisted event log: for each
   * (tokenId, marketId) pair in position_opened_events minus
   * position_dumped_events, emit one OpenPosition with aggregated size
   * and token-weighted average fill price. Callers use this at startup
   * to restore state.openPositions so the unwind engine can resume
   * draining in-flight positions across a restart boundary.
   */
  loadOpenPositionsFromEvents(): Promise<OpenPosition[]>;

  /**
   * Returns the set of tokenIds that already have at least one
   * `position_opened_events` row. Used at boot to detect "orphan"
   * positions — wallet inventory the data-api position-reconciler
   * surfaced but the bot never recorded a fill for (the BUY trade
   * event got lost between user-ws subscription drops). Without a
   * row in this table the dashboard's cockpit API has no way to
   * know about the position, even though the bot's in-memory state
   * does.
   */
  loadKnownPositionOpenedTokenIds(): Promise<Set<string>>;

  // ── Market runtime state (actual state — bot-written) ──────────

  /** Load all persisted runtime state (for reconciliation on startup). */
  loadAllMarketRuntimeState(): Promise<Record<string, PersistedRuntimeState>>;

  /** Upsert a single market's runtime state snapshot. */
  upsertMarketRuntimeState(marketId: string, state: MarketState): Promise<void>;

  // ── Event inserts (one per event type) ─────────────────────────
  insertMidpointEvent(event: MidpointUpdatedEvent): Promise<void>;
  /**
   * Record a single executed order leg (BUY fill, passive SELL fill, FAK
   * SELL fill — anything that produced a confirmed on-chain trade).
   * Persists to `order_executions` (formerly `fill_events`).
   */
  insertOrderExecution(event: OrderFilledEvent): Promise<void>;
  insertOrderPlacedEvent(event: OrderPlacedEvent): Promise<void>;
  insertOrderCancelledEvent(event: OrderCancelledEvent): Promise<void>;
  insertLpSpreadEvent(event: LpSpreadCalculatedEvent): Promise<void>;
  insertLpDumpCompletedEvent(event: LpDumpCompletedEvent): Promise<void>;
  insertPositionOpenedEvent(event: PositionOpenedEvent): Promise<void>;
  insertPositionDumpedEvent(event: PositionDumpedEvent): Promise<void>;
  insertMarketPhaseChangedEvent(event: MarketPhaseChangedEvent): Promise<void>;
  insertMarketRemovedEvent(event: MarketRemovedEvent): Promise<void>;
  insertMarketFillTrippedEvent(event: MarketFillTrippedEvent): Promise<void>;
  insertScannerRunEvent(event: ScannerRunEvent): Promise<void>;
  insertTickSpreadEvent(event: TickSpreadEvent): Promise<void>;
  insertTickRiskEvent(event: TickRiskEvent): Promise<void>;
  /**
   * Insert one batch of scanner candidates.
   * All rows share the same scannedAt timestamp (the batch grouping key).
   */
  insertScannerCandidates(
    candidates: Array<{
      rank: number;
      marketId: string;
      title: string;
      ratePerDay: number;
      competitiveness: number;
      rewardScore: number;
      rewardsMaxSpread: number;
      outcome: string;
      outcomeDetail?: string | null;
      eventStartTime?: string | null;
      eventSlug?: string | null;
      minOrderSize?: number | null;
      volume24h?: number;
      // Trade-derived metrics — null when the market was pre-filtered before
      // fetchTrades24h ran, so we genuinely don't know the value (not 0).
      bidVol24h?: number | null;
      askVol24h?: number | null;
      depthBidUsdc?: number | null;
      depthAskUsdc?: number | null;
      queueAheadUsdc?: number | null;
      noQueueAheadUsdc?: number | null;
      fillRisk?: number | null;
      marketShareFactor?: number | null;
      expectedDailyReward?: number | null;
      expectedFillsPerDay?: number | null;
      dumpCostPerDay?: number | null;
      feeCostPerDay?: number | null;
      compositeScore?: number | null;
      shieldUsdc?: number | null;
      shieldUsdcNo?: number | null;
      shieldFailedSide?: "bid" | "ask" | "both" | null;
      dumpBookFailedSide?: "bid" | "ask" | "both" | null;
    }>,
    scannedAt: Date,
  ): Promise<void>;

  /**
   * Upsert the bot's derived L2 credentials.
   * Called once on every bot startup so the dashboard can read them from the DB
   * without needing POLY_* environment variables.
   */
  upsertWalletCredentials(creds: {
    address: string;
    apiKey: string;
    apiSecret: string;
    apiPassphrase: string;
    clobUrl: string;
    signatureType: number;
    /** Gnosis Safe proxy address; undefined for plain EOA wallets. */
    proxyAddress?: string;
  }): Promise<void>;

  // ── Bot config (versioned strategy params) ─────────────────────

  /**
   * Return the most-recently saved bot config row, or null if the table is empty.
   * The bot uses this on startup; falls back to hardcoded defaults when null.
   */
  loadLatestBotConfig(): Promise<BotConfigRow | null>;

  /**
   * Insert a new versioned config row (one per dashboard save).
   * Returns the auto-assigned id.
   */
  insertBotConfig(cfg: BotConfigInsert): Promise<number>;

  // ── Bot control (supervisor singleton) ─────────────────────────

  /** Read the singleton bot_control row. Always returns a row (seeded by migration). */
  loadBotControl(): Promise<BotControlRow>;

  /**
   * Partial update of the singleton bot_control row.
   * The supervisor calls this to flip status / clear pendingCommand.
   * The dashboard calls this to set pendingCommand.
   */
  updateBotControl(patch: Partial<Omit<BotControlRow, "id" | "updatedAt">>): Promise<void>;

  /** Close the connection pool. */
  close(): Promise<void>;
};

/**
 * Create the database adapter.
 *
 * All database reads and writes go through this single adapter.
 * No other file should import Drizzle or touch the DB directly.
 */
export function createDbAdapter(databaseUrl: string): DbAdapter {
  const sqlClient = postgres(databaseUrl);
  const db = drizzle(sqlClient, { schema });

  return {
    // ── Market Config (desired state) ────────────────────────

    async loadMarketConfigs(): Promise<PersistedMarketConfig[]> {
      const rows = await db
        .select()
        .from(schema.marketConfigs)
        .where(ne(schema.marketConfigs.status, "DISABLED"));

      return rows.map(rowToPersistedMarketConfig);
    },

    /**
     * Load market configs by exact ids — bypasses the `status != "DISABLED"`
     * filter that `loadMarketConfigs` applies. Used at boot when the
     * data-api position-reconciler discovers an on-chain position whose
     * market was previously DISABLED in the DB (e.g. the bot lost the WS
     * trade event for the BUY, never tripped the market to FILL_TRIPPED,
     * but the wallet still holds the inventory). The unwind engine needs
     * the title / yes-no token map / tickSize / makerFeeRate to drain it
     * cleanly; the regular reconciler skips DISABLED rows so we have to
     * re-fetch them here. Returns an empty array if `ids` is empty.
     */
    async loadMarketConfigsByIds(ids: ReadonlyArray<string>): Promise<PersistedMarketConfig[]> {
      if (ids.length === 0) return [];
      const rows = await db
        .select()
        .from(schema.marketConfigs)
        .where(inArray(schema.marketConfigs.marketId, ids as string[]));
      return rows.map(rowToPersistedMarketConfig);
    },

    async upsertMarketConfig(
      config: LpMarketConfig,
      status: MarketPhase,
      rewardScore: number,
    ): Promise<void> {
      const negRiskMarketId =
        config.negRisk ? (config as { negRiskMarketID: string }).negRiskMarketID : null;

      const values = {
        marketId: config.marketId,
        title: config.title,
        yesTokenId: config.yesTokenId,
        noTokenId: config.noTokenId,
        minOrderSize: String(config.minOrderSize),
        rewardsMaxSpread: String(config.rewardsMaxSpread),
        ratePerDay: String(config.ratePerDay),
        competitiveness: String(config.competitiveness),
        rewardScore: String(rewardScore),
        maxPosition: config.maxPosition,
        eventStartTime: config.eventStartTime ?? null,
        eventSlug: config.eventSlug ?? null,
        outcomeYes: config.outcomeYes ?? null,
        outcomeNo: config.outcomeNo ?? null,
        makerFeeRate: config.makerFeeRate,
        bidVol24h: String(config.bidVol24h),
        askVol24h: String(config.askVol24h),
        marketShareFactor: String(config.marketShareFactor),
        compositeScore: String(config.compositeScore),
        negRisk: config.negRisk,
        negRiskMarketId,
        status,
        updatedAt: new Date(),
      };

      // FILL_TRIPPED is terminal across the bot's lifetime, including
      // restarts. Don't let the scanner clobber a previously-tripped row
      // back to ELIGIBLE / ACTIVE on its next periodic sweep — that would
      // re-quote a market the operator has decided to lock out forever.
      // The WHERE clause on the update path skips rows already tripped.
      // Inserts (genuine new markets) are unaffected.
      await db
        .insert(schema.marketConfigs)
        .values(values)
        .onConflictDoUpdate({
          target: schema.marketConfigs.marketId,
          set: values,
          where: ne(schema.marketConfigs.status, "FILL_TRIPPED"),
        });
    },

    async updateMarketConfigStatus(marketId: string, status: MarketPhase): Promise<void> {
      // FILL_TRIPPED is terminal — never overwrite it with anything else.
      // The reducer enforces this in-memory; this is the database
      // companion. Promotion INTO FILL_TRIPPED is always allowed; same-
      // status idempotent re-writes are also fine. Anything that would
      // transition OUT is dropped.
      if (status === "FILL_TRIPPED") {
        await db
          .update(schema.marketConfigs)
          .set({ status, updatedAt: new Date() })
          .where(eq(schema.marketConfigs.marketId, marketId));
        return;
      }
      await db
        .update(schema.marketConfigs)
        .set({ status, updatedAt: new Date() })
        .where(
          and(
            eq(schema.marketConfigs.marketId, marketId),
            ne(schema.marketConfigs.status, "FILL_TRIPPED"),
          ),
        );
    },

    async disableAllMarkets(): Promise<void> {
      // Preserve FILL_TRIPPED rows: they point at markets where the bot
      // still holds inventory on-chain, and the unwind engine needs the
      // config row to resume draining after a restart. Wiping them to
      // DISABLED would orphan the position — the cockpit's unwinding card
      // query joins status=FILL_TRIPPED × openPositionByToken, and the
      // in-memory unwind loop reads state.marketConfigs for tickSize /
      // makerFeeRate / negRisk when posting SELLs.
      await db
        .update(schema.marketConfigs)
        .set({ status: "DISABLED", updatedAt: new Date() })
        .where(
          and(
            ne(schema.marketConfigs.status, "DISABLED"),
            ne(schema.marketConfigs.status, "FILL_TRIPPED"),
          ),
        );
    },

    async loadOpenPositionsFromEvents(): Promise<OpenPosition[]> {
      // Sum opened − dumped per (tokenId, marketId). Only emit a position
      // when the remaining size is positive (> 0). A token with no opened
      // rows, or fully dumped opened, returns no entries.
      //
      // We need tickSize / makerFeeRate / minOrderSize / negRisk fields
      // to populate OpenPosition — those are captured at fill time in
      // position_opened_events and carried verbatim into OpenPosition
      // (mirrors the reducer at reducePositionOpened).
      const rows = await db.execute<{
        token_id: string;
        market_id: string;
        neg_risk: boolean;
        maker_fee_rate: number;
        tick_size: string;
        min_order_size: string;
        total_opened: string;
        weighted_notional: string;
        first_filled_at: Date | string;
        last_filled_at: Date | string;
      }>(sql`
        SELECT o.token_id,
               o.market_id,
               -- MIN/MAX on fields that are constant per token at fill time.
               -- In practice every fill on a tokenId is recorded with the
               -- same neg_risk / tick_size / maker_fee_rate / min_order_size,
               -- but defensively we take MIN so a stale schema doesn't
               -- crash the aggregate.
               BOOL_AND(o.neg_risk)                AS neg_risk,
               MIN(o.maker_fee_rate)               AS maker_fee_rate,
               MIN(o.tick_size)                    AS tick_size,
               MIN(o.min_order_size)               AS min_order_size,
               SUM(o.size::numeric)                AS total_opened,
               SUM(o.size::numeric * o.price::numeric) AS weighted_notional,
               MIN(o.timestamp)                    AS first_filled_at,
               MAX(o.timestamp)                    AS last_filled_at
        FROM position_opened_events o
        GROUP BY o.token_id, o.market_id
      `);

      // Subtract total dumped per token, then emit live positions only.
      const dumpedRows = await db.execute<{
        token_id: string;
        total_dumped: string;
      }>(sql`
        SELECT token_id, SUM(size::numeric) AS total_dumped
        FROM position_dumped_events
        GROUP BY token_id
      `);
      const dumpedByToken = new Map<string, number>(
        dumpedRows.map((r) => [r.token_id, Number(r.total_dumped)]),
      );

      const toDate = (v: Date | string): Date =>
        v instanceof Date ? v : new Date(v);

      const positions: OpenPosition[] = [];
      for (const r of rows) {
        const totalOpened = Number(r.total_opened);
        const totalDumped = dumpedByToken.get(r.token_id) ?? 0;
        const size = totalOpened - totalDumped;
        if (size <= 0) continue;
        const avgFillPrice =
          totalOpened > 0 ? Number(r.weighted_notional) / totalOpened : 0;
        positions.push({
          marketId: r.market_id as OpenPosition["marketId"],
          tokenId: r.token_id as OpenPosition["tokenId"],
          negRisk: r.neg_risk,
          makerFeeRate: r.maker_fee_rate,
          tickSize: Number(r.tick_size),
          minOrderSize: Number(r.min_order_size),
          size,
          avgFillPrice,
          firstFilledAt: toDate(r.first_filled_at),
          lastFilledAt: toDate(r.last_filled_at),
        });
      }
      return positions;
    },

    async loadKnownPositionOpenedTokenIds(): Promise<Set<string>> {
      // DISTINCT keeps the result tiny even on busy bots — one row per
      // tokenId we've ever seen a fill for, regardless of how many
      // partial fills + Phase-1 ticks contributed to the position.
      const rows = await db.execute<{ token_id: string }>(sql`
        SELECT DISTINCT token_id FROM position_opened_events
      `);
      const result = new Set<string>();
      for (const r of rows) result.add(r.token_id);
      return result;
    },

    // ── Market Runtime State (actual state) ───────────────────

    async loadAllMarketRuntimeState(): Promise<Record<string, PersistedRuntimeState>> {
      const rows = await db.select().from(schema.marketRuntimeState);
      const result: Record<string, PersistedRuntimeState> = {};

      for (const row of rows) {
        const entry: PersistedRuntimeState = {
          midpoint: Number(row.midpoint),
        };
        result[row.marketId] = entry;
      }

      return result;
    },

    async upsertMarketRuntimeState(marketId: string, s: MarketState): Promise<void> {
      const values = {
        marketId,
        midpoint: String(s.midpoint),
        updatedAt: new Date(),
      };

      await db.insert(schema.marketRuntimeState).values(values).onConflictDoUpdate({
        target: schema.marketRuntimeState.marketId,
        set: values,
      });
    },

    // ── Event Inserts ─────────────────────────────────────────────

    async insertMidpointEvent(e: MidpointUpdatedEvent): Promise<void> {
      await db.insert(schema.midpointEvents).values({
        marketId: e.marketId,
        oldPrice: String(e.oldPrice),
        newPrice: String(e.newPrice),
        bestBid: String(e.bestBid),
        bestAsk: String(e.bestAsk),
        timestamp: e.timestamp,
      });
    },

    async insertOrderExecution(e: OrderFilledEvent): Promise<void> {
      await db.insert(schema.orderExecutions).values({
        orderId: e.orderId,
        marketId: e.marketId,
        tokenId: e.tokenId,
        side: e.side,
        price: String(e.price),
        filledSize: String(e.filledSize),
        transactionHash: e.transactionHash || null,
        timestamp: e.timestamp,
      });
    },

    async insertOrderPlacedEvent(e: OrderPlacedEvent): Promise<void> {
      await db.insert(schema.orderPlacedEvents).values({
        orderId: e.orderId,
        marketId: e.marketId,
        tokenId: e.tokenId,
        side: e.side,
        price: String(e.price),
        size: String(e.size),
        layer: e.layer,
        timestamp: e.timestamp,
      });
    },

    async insertOrderCancelledEvent(e: OrderCancelledEvent): Promise<void> {
      await db.insert(schema.orderCancelledEvents).values({
        orderId: e.orderId,
        marketId: e.marketId,
        reason: e.reason,
        timestamp: e.timestamp,
      });
    },

    async insertLpSpreadEvent(e: LpSpreadCalculatedEvent): Promise<void> {
      await db.insert(schema.lpSpreadEvents).values({
        marketId: e.marketId,
        bidPrice: String(e.bidPrice),
        askPrice: String(e.askPrice),
        totalSpread: String(e.totalSpread),
        spreadRatio: String(e.spreadRatio),
        trigger: e.trigger,
        timestamp: e.timestamp,
      });
    },

    async insertLpDumpCompletedEvent(e: LpDumpCompletedEvent): Promise<void> {
      await db.insert(schema.lpDumpCompletedEvents).values({
        marketId: e.marketId,
        tokenId: e.tokenId,
        dumpPrice: String(e.dumpPrice),
        size: String(e.size),
        spreadCost: String(e.spreadCost),
        transactionHashes: [...e.transactionHashes],
        timestamp: e.timestamp,
      });
    },

    async insertPositionOpenedEvent(e: PositionOpenedEvent): Promise<void> {
      await db.insert(schema.positionOpenedEvents).values({
        marketId: e.marketId,
        tokenId: e.tokenId,
        negRisk: e.negRisk,
        makerFeeRate: String(e.makerFeeRate),
        tickSize: String(e.tickSize),
        minOrderSize: String(e.minOrderSize),
        size: String(e.size),
        price: String(e.price),
        timestamp: e.timestamp,
      });
    },

    async insertPositionDumpedEvent(e: PositionDumpedEvent): Promise<void> {
      await db.insert(schema.positionDumpedEvents).values({
        orderId: e.orderId,
        tokenId: e.tokenId,
        size: String(e.size),
        dumpPrice: String(e.dumpPrice),
        transactionHashes: [...e.transactionHashes],
        timestamp: e.timestamp,
      });
    },

    async insertMarketPhaseChangedEvent(e: MarketPhaseChangedEvent): Promise<void> {
      await db.insert(schema.marketPhaseLog).values({
        marketId: e.marketId,
        oldPhase: e.oldPhase,
        newPhase: e.newPhase,
        reason: e.reason,
        timestamp: e.timestamp,
      });
    },

    async insertMarketRemovedEvent(e: MarketRemovedEvent): Promise<void> {
      await db.insert(schema.marketRemovedEvents).values({
        marketId: e.marketId,
        reason: e.reason,
        timestamp: e.timestamp,
      });
    },

    async insertMarketFillTrippedEvent(e: MarketFillTrippedEvent): Promise<void> {
      // Reuses the market_removed_events table — fill-tripped is a terminal removal
      // with a fixed reason so the auditor can distinguish fills from normal rotations.
      await db.insert(schema.marketRemovedEvents).values({
        marketId: e.marketId,
        reason: "fill_tripped",
        timestamp: e.timestamp,
      });
    },

    async insertScannerRunEvent(e: ScannerRunEvent): Promise<void> {
      await db.insert(schema.scannerRunEvents).values({
        configsReturned: e.configsReturned,
        liveSlotsBeforeRun: e.liveSlotsBeforeRun,
        availableSlots: e.availableSlots,
        added: JSON.stringify(e.added),
        removed: JSON.stringify(e.removed),
        updated: JSON.stringify(e.updated),
        noChange: e.noChange,
        skippedCount: e.skippedCount,
        skippedDueToCapital: e.skippedDueToCapital,
        capitalToUnlockNext: e.capitalToUnlockNext,
        timestamp: e.timestamp,
      });
    },

    async insertTickSpreadEvent(e: TickSpreadEvent): Promise<void> {
      await db.insert(schema.tickSpreadEvents).values({
        marketId: e.marketId,
        tickCount: e.tickCount,
        timestamp: e.timestamp,
      });
    },

    async insertTickRiskEvent(e: TickRiskEvent): Promise<void> {
      await db.insert(schema.tickRiskEvents).values({
        marketId: e.marketId,
        tickCount: e.tickCount,
        timestamp: e.timestamp,
      });
    },

    async insertScannerCandidates(
      candidates: Array<{
        rank: number;
        marketId: string;
        title: string;
        ratePerDay: number;
        competitiveness: number;
        rewardScore: number;
        rewardsMaxSpread: number;
        outcome: string;
        outcomeDetail?: string | null;
        eventStartTime?: string | null;
        eventSlug?: string | null;
        minOrderSize?: number | null;
        volume24h?: number;
        // Trade-derived metrics — null when the market was pre-filtered before
        // fetchTrades24h ran, so we genuinely don't know the value (not 0).
        bidVol24h?: number | null;
        askVol24h?: number | null;
        depthBidUsdc?: number | null;
        depthAskUsdc?: number | null;
        queueAheadUsdc?: number | null;
        noQueueAheadUsdc?: number | null;
        fillRisk?: number | null;
        marketShareFactor?: number | null;
        expectedDailyReward?: number | null;
        expectedFillsPerDay?: number | null;
        dumpCostPerDay?: number | null;
        feeCostPerDay?: number | null;
        compositeScore?: number | null;
        shieldUsdc?: number | null;
        shieldUsdcNo?: number | null;
        shieldFailedSide?: "bid" | "ask" | "both" | null;
        dumpBookFailedSide?: "bid" | "ask" | "both" | null;
      }>,
      scannedAt: Date,
    ): Promise<void> {
      if (candidates.length === 0) return;
      const toNumeric = (n: number | null | undefined): string | null =>
        n === null || n === undefined ? null : String(n);
      await db.insert(schema.scannerCandidates).values(
        candidates.map((c) => ({
          scannedAt,
          rank: c.rank,
          marketId: c.marketId,
          title: c.title,
          ratePerDay: String(c.ratePerDay),
          competitiveness: String(c.competitiveness),
          rewardScore: String(c.rewardScore),
          rewardsMaxSpread: String(c.rewardsMaxSpread),
          outcome: c.outcome,
          outcomeDetail: c.outcomeDetail ?? null,
          eventStartTime: c.eventStartTime ?? null,
          eventSlug: c.eventSlug ?? null,
          minOrderSize: c.minOrderSize ?? null,
          // volume24h stays NOT NULL in the schema — Phase 2 guarantees it.
          volume24h: String(c.volume24h ?? 0),
          // Preserve "unknown" as null so the dashboard can render "—" for
          // preFilter skips that never fetched trades.
          bidVol24h: toNumeric(c.bidVol24h),
          askVol24h: toNumeric(c.askVol24h),
          depthBidUsdc: toNumeric(c.depthBidUsdc),
          depthAskUsdc: toNumeric(c.depthAskUsdc),
          queueAheadUsdc: toNumeric(c.queueAheadUsdc),
          noQueueAheadUsdc: toNumeric(c.noQueueAheadUsdc),
          fillRisk: toNumeric(c.fillRisk),
          marketShareFactor: toNumeric(c.marketShareFactor),
          expectedDailyReward: toNumeric(c.expectedDailyReward),
          expectedFillsPerDay: toNumeric(c.expectedFillsPerDay),
          dumpCostPerDay: toNumeric(c.dumpCostPerDay),
          feeCostPerDay: toNumeric(c.feeCostPerDay),
          compositeScore: toNumeric(c.compositeScore),
          shieldUsdc: toNumeric(c.shieldUsdc),
          shieldUsdcNo: toNumeric(c.shieldUsdcNo),
          shieldFailedSide: c.shieldFailedSide ?? null,
          dumpBookFailedSide: c.dumpBookFailedSide ?? null,
        })),
      );
    },

    // ── Bot config (versioned) ────────────────────────────────

    async loadLatestBotConfig(): Promise<BotConfigRow | null> {
      const rows = await db
        .select()
        .from(schema.botConfig)
        .orderBy(desc(schema.botConfig.id))
        .limit(1);
      if (rows.length === 0) return null;
      const r = rows[0]!;
      return {
        id: r.id,
        createdAt: r.createdAt,
        depthShieldMultiplier: r.depthShieldMultiplier,
        depthShieldMinUsdc: r.depthShieldMinUsdc,
        depthShieldTolerancePct: r.depthShieldTolerancePct ?? null,
        stopLossThreshold: r.stopLossThreshold,
        totalCapital: r.totalCapital,
        bypassMinOrderSizeCheck: r.bypassMinOrderSizeCheck,
        orderSizingTolerancePct: r.orderSizingTolerancePct ?? null,
        pollIntervalMs: r.pollIntervalMs,
        fastScanIntervalMs: r.fastScanIntervalMs ?? null,
        minRatePerDay: r.minRatePerDay,
        maxActiveMarkets: r.maxActiveMarkets,
        allowedTagSlugs: r.allowedTagSlugs ?? null,
        scannerMode: r.scannerMode ?? null,
        skipMarketsStartingWithinHours: r.skipMarketsStartingWithinHours ?? null,
        absentScanTolerance: r.absentScanTolerance ?? null,
        hysteresisMarginPct: r.hysteresisMarginPct ?? null,
        tickIntervalMs: r.tickIntervalMs,
        unwindIntervalMs: r.unwindIntervalMs,
        periodicRepostIntervalMs: r.periodicRepostIntervalMs ?? null,
        preEventFakThresholdHours: r.preEventFakThresholdHours ?? null,
        maxDumpSlippage: r.maxDumpSlippage ?? null,
        operatingMode: r.operatingMode ?? null,
      };
    },

    async insertBotConfig(cfg: BotConfigInsert): Promise<number> {
      const rows = await db
        .insert(schema.botConfig)
        .values({
          createdAt: new Date(),
          depthShieldMultiplier: cfg.depthShieldMultiplier,
          depthShieldMinUsdc: cfg.depthShieldMinUsdc,
          depthShieldTolerancePct: cfg.depthShieldTolerancePct ?? null,
          stopLossThreshold: cfg.stopLossThreshold,
          totalCapital: cfg.totalCapital,
          bypassMinOrderSizeCheck: cfg.bypassMinOrderSizeCheck,
          orderSizingTolerancePct: cfg.orderSizingTolerancePct ?? null,
          pollIntervalMs: cfg.pollIntervalMs,
          fastScanIntervalMs: cfg.fastScanIntervalMs ?? null,
          minRatePerDay: cfg.minRatePerDay,
          maxActiveMarkets: cfg.maxActiveMarkets,
          allowedTagSlugs: cfg.allowedTagSlugs ?? null,
          scannerMode: cfg.scannerMode ?? null,
          skipMarketsStartingWithinHours: cfg.skipMarketsStartingWithinHours ?? null,
          absentScanTolerance: cfg.absentScanTolerance ?? null,
          hysteresisMarginPct: cfg.hysteresisMarginPct ?? null,
          tickIntervalMs: cfg.tickIntervalMs,
          unwindIntervalMs: cfg.unwindIntervalMs,
          periodicRepostIntervalMs: cfg.periodicRepostIntervalMs ?? null,
          preEventFakThresholdHours: cfg.preEventFakThresholdHours ?? null,
          maxDumpSlippage: cfg.maxDumpSlippage ?? null,
          operatingMode: cfg.operatingMode ?? null,
        })
        .returning({ id: schema.botConfig.id });
      return rows[0]!.id;
    },

    // ── Bot control (supervisor singleton) ───────────────────

    async loadBotControl(): Promise<BotControlRow> {
      const rows = await db
        .select()
        .from(schema.botControl)
        .where(eq(schema.botControl.id, "singleton"))
        .limit(1);
      // Row is seeded by migration — should always exist.
      const r = rows[0] ?? {
        id: "singleton",
        status: "stopped",
        pendingCommand: null,
        activeConfigId: null,
        lastStartedAt: null,
        lastStoppedAt: null,
        crashReason: null,
        updatedAt: new Date(),
      };
      return {
        id: r.id,
        status: r.status as BotControlStatus,
        pendingCommand: (r.pendingCommand ?? null) as BotControlCommand | null,
        activeConfigId: r.activeConfigId ?? null,
        lastStartedAt: r.lastStartedAt ?? null,
        lastStoppedAt: r.lastStoppedAt ?? null,
        crashReason: r.crashReason ?? null,
        updatedAt: r.updatedAt,
      };
    },

    async updateBotControl(patch: Partial<Omit<BotControlRow, "id" | "updatedAt">>): Promise<void> {
      await db
        .insert(schema.botControl)
        .values({
          id: "singleton",
          status: patch.status ?? "stopped",
          pendingCommand: patch.pendingCommand ?? null,
          activeConfigId: patch.activeConfigId ?? null,
          lastStartedAt: patch.lastStartedAt ?? null,
          lastStoppedAt: patch.lastStoppedAt ?? null,
          crashReason: patch.crashReason ?? null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.botControl.id,
          set: {
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            // null is a valid value for pendingCommand (clearing it), so always include
            // it when explicitly passed. The spread handles this correctly.
            ...(patch.pendingCommand !== undefined ? { pendingCommand: patch.pendingCommand } : {}),
            ...(patch.activeConfigId !== undefined ? { activeConfigId: patch.activeConfigId } : {}),
            ...(patch.lastStartedAt !== undefined ? { lastStartedAt: patch.lastStartedAt } : {}),
            ...(patch.lastStoppedAt !== undefined ? { lastStoppedAt: patch.lastStoppedAt } : {}),
            ...(patch.crashReason !== undefined ? { crashReason: patch.crashReason } : {}),
            updatedAt: new Date(),
          },
        });
    },

    // ── Wallet credentials ─────────────────────────────────────

    async upsertWalletCredentials(creds): Promise<void> {
      await db
        .insert(schema.walletCredentials)
        .values({
          id: "singleton",
          address: creds.address,
          apiKey: creds.apiKey,
          apiSecret: creds.apiSecret,
          apiPassphrase: creds.apiPassphrase,
          clobUrl: creds.clobUrl,
          signatureType: creds.signatureType,
          proxyAddress: creds.proxyAddress ?? null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.walletCredentials.id,
          set: {
            address: creds.address,
            apiKey: creds.apiKey,
            apiSecret: creds.apiSecret,
            apiPassphrase: creds.apiPassphrase,
            clobUrl: creds.clobUrl,
            signatureType: creds.signatureType,
            proxyAddress: creds.proxyAddress ?? null,
            updatedAt: new Date(),
          },
        });
    },

    // ── Lifecycle ──────────────────────────────────────────────

    async close(): Promise<void> {
      await sqlClient.end();
    },
  };
}
