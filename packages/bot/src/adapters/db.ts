import { drizzle } from "drizzle-orm/postgres-js";
import { desc, eq, ne, sql } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import * as schema from "../db/schema";
import type { MarketState, MarketPhase } from "../domain/state";
import type { LpMarketConfig } from "../domain/config";
import type {
  MidpointUpdatedEvent,
  OrderFilledEvent,
  OrderPlacedEvent,
  OrderCancelledEvent,
  LpSpreadCalculatedEvent,
  LpDumpCompletedEvent,
  LpDumpFailedEvent,
  MarketFillTrippedEvent,
  CircuitTrippedEvent,
  CircuitResetEvent,
  MarketPhaseChangedEvent,
  MarketRemovedEvent,
  ScannerRunEvent,
  DailyResetEvent,
  TickSpreadEvent,
  TickRiskEvent,
  RewardEarningsFetchedEvent,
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

// ─── Types ───────────────────────────────────────────────────────

export type PersistedCostBasis = Readonly<{
  avgYesCost: number;
  avgNoCost: number;
}>;

/**
 * Market config as loaded from the DB.
 * Includes the current phase status so the reconciler can restore phases.
 */
export type PersistedMarketConfig = LpMarketConfig & {
  status: MarketPhase;
  rewardScore: number;
};

/** Runtime state snapshot — one row per market, written by the bot. */
export type PersistedRuntimeState = Readonly<{
  midpoint: number;
  yesBalance: number;
  noBalance: number;
  avgYesCost: number;
  avgNoCost: number;
  realizedPnl: number;
  unrealizedPnl: number;
  tripped: boolean;
  hardTripped: boolean;
  reason?: string;
  trippedAt?: Date;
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

  // ── Market runtime state (actual state — bot-written) ──────────

  /** Load all persisted runtime state (for reconciliation on startup). */
  loadAllMarketRuntimeState(): Promise<Record<string, PersistedRuntimeState>>;

  /** Upsert a single market's runtime state snapshot. */
  upsertMarketRuntimeState(marketId: string, state: MarketState): Promise<void>;

  // ── Reconciler queries ─────────────────────────────────────────

  /** Load cost basis (avgYesCost, avgNoCost) computed from fill events. */
  loadCostBasis(): Promise<Record<string, PersistedCostBasis>>;

  /** Daily starting PnL from the most recent daily reset. */
  loadDailyStartingPnl(): Promise<number>;

  // ── Event inserts (one per event type) ─────────────────────────
  insertMidpointEvent(event: MidpointUpdatedEvent): Promise<void>;
  insertFillEvent(event: OrderFilledEvent): Promise<void>;
  insertOrderPlacedEvent(event: OrderPlacedEvent): Promise<void>;
  insertOrderCancelledEvent(event: OrderCancelledEvent): Promise<void>;
  insertLpSpreadEvent(event: LpSpreadCalculatedEvent): Promise<void>;
  insertLpDumpCompletedEvent(event: LpDumpCompletedEvent): Promise<void>;
  insertLpDumpFailedEvent(event: LpDumpFailedEvent): Promise<void>;
  insertCircuitTrippedEvent(event: CircuitTrippedEvent): Promise<void>;
  insertCircuitResetEvent(event: CircuitResetEvent): Promise<void>;
  insertMarketPhaseChangedEvent(event: MarketPhaseChangedEvent): Promise<void>;
  insertMarketRemovedEvent(event: MarketRemovedEvent): Promise<void>;
  insertMarketFillTrippedEvent(event: MarketFillTrippedEvent): Promise<void>;
  insertScannerRunEvent(event: ScannerRunEvent): Promise<void>;
  insertDailyReset(event: DailyResetEvent): Promise<void>;
  insertTickSpreadEvent(event: TickSpreadEvent): Promise<void>;
  insertTickRiskEvent(event: TickRiskEvent): Promise<void>;
  insertRewardEarningsFetchedEvent(event: RewardEarningsFetchedEvent): Promise<void>;
  /**
   * Upsert a daily reward earnings record for a market.
   * Keyed on (marketId, date) — safe to call multiple times on the same day
   * (e.g. after a restart); subsequent calls update in place.
   */
  upsertRewardEarnings(row: {
    marketId: string;
    date: string;
    rewardsUsdc: number;
    ratePerDay: number;
    capitalDeployed: number;
    efficiency: number;
    /** Wallet's share of the reward pool in percent (0–100). 0 when not yet settled. */
    earningPercentage?: number;
  }): Promise<void>;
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
      minOrderSize?: number | null;
      volume24h?: number;
      depthBidUsdc?: number;
      depthAskUsdc?: number;
      fillRisk?: number;
      recentFillRisk?: number;
      marketShareFactor?: number;
      compositeScore?: number;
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
        .where(ne(schema.marketConfigs.status, "disabled"));

      return rows.map((row): PersistedMarketConfig => {
        const base = {
          title: row.title,
          marketId: row.marketId as `0x${string}`,
          yesTokenId: row.yesTokenId,
          noTokenId: row.noTokenId,
          minOrderSize: Number(row.minOrderSize),
          rewardsMaxSpread: Number(row.rewardsMaxSpread),
          ratePerDay: Number(row.ratePerDay),
          competitiveness: Number(row.competitiveness),
          maxPosition: row.maxPosition,
          eventStartTime: row.eventStartTime ?? null,
          makerFeeRate: row.makerFeeRate ?? 0,
          volume24h: 0, // DB-restored configs don't have live data — refreshed on next scan
          depthBidUsdc: 0,
          depthAskUsdc: 0,
          fillRisk: 0,
          recentFillRisk: 0,
          marketShareFactor: 0, // unknown until first scan — 0 prevents stale ranking
          compositeScore: Number(row.rewardScore), // fallback to rewardScore until first scan
          shieldUsdc: 0, // unknown until first scan — 0 means no shield data yet
          status: parsePhase(row.status),
          rewardScore: Number(row.rewardScore),
        };

        if (row.negRisk && row.negRiskMarketId !== null) {
          return { ...base, negRisk: true, negRiskMarketID: row.negRiskMarketId };
        }
        return { ...base, negRisk: false };
      });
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
        makerFeeRate: config.makerFeeRate,
        negRisk: config.negRisk,
        negRiskMarketId,
        status,
        updatedAt: new Date(),
      };

      await db
        .insert(schema.marketConfigs)
        .values(values)
        .onConflictDoUpdate({
          target: schema.marketConfigs.marketId,
          set: values,
        });
    },

    async updateMarketConfigStatus(marketId: string, status: MarketPhase): Promise<void> {
      await db
        .update(schema.marketConfigs)
        .set({ status, updatedAt: new Date() })
        .where(eq(schema.marketConfigs.marketId, marketId));
    },

    // ── Market Runtime State (actual state) ───────────────────

    async loadAllMarketRuntimeState(): Promise<Record<string, PersistedRuntimeState>> {
      const rows = await db.select().from(schema.marketRuntimeState);
      const result: Record<string, PersistedRuntimeState> = {};

      for (const row of rows) {
        const entry: PersistedRuntimeState = {
          midpoint: Number(row.midpoint),
          yesBalance: Number(row.yesBalance),
          noBalance: Number(row.noBalance),
          avgYesCost: Number(row.avgYesCost),
          avgNoCost: Number(row.avgNoCost),
          realizedPnl: Number(row.realizedPnl),
          unrealizedPnl: Number(row.unrealizedPnl),
          tripped: row.tripped,
          hardTripped: row.hardTripped,
          ...(row.reason !== null && { reason: row.reason }),
          ...(row.trippedAt !== null && { trippedAt: row.trippedAt }),
        };
        result[row.marketId] = entry;
      }

      return result;
    },

    async upsertMarketRuntimeState(marketId: string, s: MarketState): Promise<void> {
      const values = {
        marketId,
        midpoint: String(s.midpoint),
        yesBalance: String(s.yesBalance),
        noBalance: String(s.noBalance),
        avgYesCost: String(s.avgYesCost),
        avgNoCost: String(s.avgNoCost),
        realizedPnl: String(s.realizedPnl),
        unrealizedPnl: String(s.unrealizedPnl),
        tripped: s.circuitBreaker.tripped,
        hardTripped: s.circuitBreaker.hardTripped,
        reason: s.circuitBreaker.reason ?? null,
        trippedAt: s.circuitBreaker.trippedAt ?? null,
        updatedAt: new Date(),
      };

      await db.insert(schema.marketRuntimeState).values(values).onConflictDoUpdate({
        target: schema.marketRuntimeState.marketId,
        set: values,
      });
    },

    // ── Cost Basis (VWAP from fill events) ─────────────────────

    async loadCostBasis(): Promise<Record<string, PersistedCostBasis>> {
      // Compute weighted-average cost per token side from all fills.
      // BUY fills → avgYesCost, SELL fills → avgNoCost.
      const rows = await db
        .select({
          marketId: schema.fillEvents.marketId,
          side: schema.fillEvents.side,
          vwap: sql<string>`
            CASE WHEN SUM(${schema.fillEvents.filledSize}::numeric) = 0 THEN 0
            ELSE SUM(${schema.fillEvents.price}::numeric * ${schema.fillEvents.filledSize}::numeric)
                 / SUM(${schema.fillEvents.filledSize}::numeric)
            END`,
        })
        .from(schema.fillEvents)
        .groupBy(schema.fillEvents.marketId, schema.fillEvents.side);

      // Accumulate mutable entries, then freeze into the result.
      const acc: Record<string, { avgYesCost: number; avgNoCost: number }> = {};
      for (const row of rows) {
        const entry = acc[row.marketId] ?? { avgYesCost: 0, avgNoCost: 0 };
        if (row.side === "BUY") {
          entry.avgYesCost = Number(row.vwap);
        } else {
          entry.avgNoCost = Number(row.vwap);
        }
        acc[row.marketId] = entry;
      }

      return acc;
    },

    async loadDailyStartingPnl(): Promise<number> {
      const result = await db
        .select({
          newStartingPnl: schema.dailyResets.newStartingPnl,
        })
        .from(schema.dailyResets)
        .orderBy(desc(schema.dailyResets.timestamp))
        .limit(1);

      const row = result[0];
      return row !== undefined ? Number(row.newStartingPnl) : 0;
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

    async insertFillEvent(e: OrderFilledEvent): Promise<void> {
      await db.insert(schema.fillEvents).values({
        orderId: e.orderId,
        marketId: e.marketId,
        tokenId: e.tokenId,
        side: e.side,
        price: String(e.price),
        filledSize: String(e.filledSize),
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
        dumpPrice: String(e.dumpPrice),
        size: String(e.size),
        spreadCost: String(e.spreadCost),
        timestamp: e.timestamp,
      });
    },

    async insertLpDumpFailedEvent(e: LpDumpFailedEvent): Promise<void> {
      await db.insert(schema.lpDumpFailedEvents).values({
        marketId: e.marketId,
        dumpSide: e.dumpSide,
        size: String(e.size),
        attempts: e.attempts,
        timestamp: e.timestamp,
      });
    },

    async insertCircuitTrippedEvent(e: CircuitTrippedEvent): Promise<void> {
      await db.insert(schema.circuitTrippedEvents).values({
        marketId: e.marketId,
        reason: e.reason,
        details: e.details,
        timestamp: e.timestamp,
      });
    },

    async insertCircuitResetEvent(e: CircuitResetEvent): Promise<void> {
      await db.insert(schema.circuitResetEvents).values({
        marketId: e.marketId,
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

    async insertDailyReset(e: DailyResetEvent): Promise<void> {
      await db.insert(schema.dailyResets).values({
        previousDayPnl: String(e.previousDayPnl),
        newStartingPnl: String(e.newStartingPnl),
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

    async insertRewardEarningsFetchedEvent(e: RewardEarningsFetchedEvent): Promise<void> {
      await db.insert(schema.rewardEarningsFetchedEvents).values({
        marketId: e.marketId,
        earnedUsdc: String(e.earnedUsdc),
        totalEarnedEpoch: String(e.totalEarnedEpoch),
        efficiency: String(e.efficiency),
        timestamp: e.timestamp,
      });
    },

    async upsertRewardEarnings(row: {
      marketId: string;
      date: string;
      rewardsUsdc: number;
      ratePerDay: number;
      capitalDeployed: number;
      efficiency: number;
      earningPercentage?: number;
    }): Promise<void> {
      const values = {
        marketId: row.marketId,
        date: row.date,
        rewardsUsdc: String(row.rewardsUsdc),
        ratePerDay: String(row.ratePerDay),
        capitalDeployed: String(row.capitalDeployed),
        efficiency: String(row.efficiency),
        earningPercentage: String(row.earningPercentage ?? 0),
      };
      await db
        .insert(schema.rewardEarnings)
        .values(values)
        .onConflictDoUpdate({
          target: [schema.rewardEarnings.marketId, schema.rewardEarnings.date],
          set: { ...values, fetchedAt: new Date() },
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
        minOrderSize?: number | null;
        volume24h?: number;
        depthBidUsdc?: number;
        depthAskUsdc?: number;
        fillRisk?: number;
        recentFillRisk?: number;
        marketShareFactor?: number;
        compositeScore?: number;
        shieldUsdc?: number;
      }>,
      scannedAt: Date,
    ): Promise<void> {
      if (candidates.length === 0) return;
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
          minOrderSize: c.minOrderSize ?? null,
          volume24h: String(c.volume24h ?? 0),
          depthBidUsdc: String(c.depthBidUsdc ?? 0),
          depthAskUsdc: String(c.depthAskUsdc ?? 0),
          fillRisk: String(c.fillRisk ?? 0),
          recentFillRisk: String(c.recentFillRisk ?? 0),
          marketShareFactor: String(c.marketShareFactor ?? 0),
          compositeScore: String(c.compositeScore ?? 0),
          shieldUsdc: String(c.shieldUsdc ?? 0),
        })),
      );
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
