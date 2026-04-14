import type { LpMarketConfig } from "../domain/config";
import type { LogAdapter } from "../domain/log";
import type { HttpClobAdapter, ClobMarket } from "./http-clob";
import type { Orderbook, OrderbookLevel } from "../domain/market";
import type { Hex } from "viem";
import { z } from "zod";
import {
  computeShieldThreshold,
  lookupFromArray,
  canSatisfyBidShield as canSatisfyBidShieldPure,
  rewardsBoundaryTicks,
  computeZoneBidDepthUsdc,
  computeZoneAskDepthUsdc,
  computeMarketShareFactor,
} from "../pure/depth-shield";
import { hasSufficientDumpLiquidity, stripBotBuyOrder } from "../pure/dump";
import { isMidpointSafeToQuote } from "../pure/lp-spread";
import {
  hasRewardsMinSize,
  hasVolumeData,
  isCompetitivenessAcceptable,
  isRewardsMaxSpreadAcceptable,
  isRewardPeriodActive,
  checkCapitalSufficiency,
  isEventScheduled,
  isEventNotStartingTooSoon,
  computeExpectedSvRatio,
  isSvRatioAcceptable,
  isMakerFeeAcceptable,
} from "../pure/market-filter";

// ─── Zod Schemas ──────────────────────────────────────────────────────
//
// Source endpoints (all on clob.polymarket.com):
//
//   GET /rewards/markets/multi
//     Returns all reward-eligible markets with pagination.
//     Confirmed response shape (April 2026 live API):
//
//     Envelope: { limit, count, next_cursor, data[] }
//     Market object:
//       condition_id, market_id, question, market_slug, event_slug
//       rewards_max_spread, rewards_min_size, market_competitiveness
//       spread, volume_24hr, one_day_price_change, end_date
//       tokens[]: { token_id, outcome, price }
//       rewards_config[]: { id, asset_address, start_date, end_date,
//                           rate_per_day, total_rewards,
//                           remaining_reward_amount?, total_days? }
//
//     NOTE: game_start_time is NOT present — requires secondary CLOB call.
//
//   GET /rewards/markets/{condition_id}
//     Per-market earnings data (same shape, single item in data[]).
//     Includes remaining_reward_amount for earnings estimation.
//
//   GET /markets/{condition_id}  (CLOB market endpoint)
//     Used to enrich with game_start_time, neg_risk, neg_risk_market_id.
//     Applied only to the filtered candidates we will actually trade.

const rewardsConfigSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  asset_address: z.string(),
  start_date: z.string(),
  end_date: z.string(),
  rate_per_day: z.number(),
  total_rewards: z.number(),
  /** May be absent in some API versions. */
  remaining_reward_amount: z.number().optional(),
  total_days: z.number().optional(),
});

const rewardsTokenSchema = z.object({
  token_id: z.string(),
  outcome: z.string(),
  price: z.number(),
});

const rewardMarketRawSchema = z
  .object({
    // z.custom<Hex> validates the 0x prefix at parse time and types the output
    // as Hex directly — no cast needed downstream.
    condition_id: z.custom<Hex>(
      (val) => typeof val === "string" && val.startsWith("0x"),
      { message: "condition_id must be a 0x hex string" },
    ),
    question: z.string(),
    market_slug: z.string().optional(),
    event_slug: z.string().optional(),
    event_id: z.string().optional(),
    rewards_max_spread: z.number(),
    rewards_min_size: z.number().optional(),
    market_competitiveness: z.number().default(0.01),
    /** Current bid-ask spread in price units (e.g. 0.07 = 7 cents). */
    spread: z.number().optional(),
    /** 24-hour trading volume in USDC. */
    volume_24hr: z.number().optional(),
    tokens: z.array(rewardsTokenSchema).optional(),
    rewards_config: z.array(rewardsConfigSchema),
  })
  .transform((raw) => {
    // Try YES/NO by name first (standard binary markets).
    // Fall back to first/second token for match markets where outcomes are
    // team or player names (esports, tennis, soccer match-winner markets).
    const yesToken =
      raw.tokens?.find((t) => t.outcome.toLowerCase() === "yes") ??
      raw.tokens?.[0];
    const noToken =
      raw.tokens?.find((t) => t.outcome.toLowerCase() === "no") ??
      raw.tokens?.[1];
    // Sum rate across all collateral assets in the reward config
    const ratePerDay = raw.rewards_config.reduce((sum, c) => sum + c.rate_per_day, 0);
    const rewardEndDate = raw.rewards_config.map((c) => c.end_date).sort().at(-1);
    // Floor at 0.01 to avoid division-by-zero for new/uncompetitive markets.
    // Keep the raw value separately so it can be stored on the market config.
    // Floor at 0.01 to avoid division-by-zero for new/uncompetitive markets.
    // Keep the raw value separately so it can be stored on the market config.
    const competitiveness = Math.max(raw.market_competitiveness, 0.01);
    return {
      conditionId: raw.condition_id,
      question: raw.question,
      yesTokenId: yesToken?.token_id,
      noTokenId: noToken?.token_id,
      /** YES token price — used as the market midpoint for filtering. */
      midpointPrice: yesToken?.price,
      rewardsMaxSpread: raw.rewards_max_spread,
      rewardsMinSize: raw.rewards_min_size,
      /** Current bid-ask spread from rewards API snapshot (price units). */
      marketSpread: raw.spread,
      ratePerDay,
      competitiveness,
      rewardEndDate,
      rewardScore: ratePerDay / competitiveness,
      volume24h: raw.volume_24hr,
      rewards_config: raw.rewards_config,
    };
  });

type RewardMarket = Omit<z.output<typeof rewardMarketRawSchema>, "rewards_config">;

const paginatedRewardMarketsSchema = z.object({
  limit: z.number(),
  count: z.number(),
  next_cursor: z.string(),
  data: z.array(z.unknown()),
});

// ─── Public Types ─────────────────────────────────────────────────────

export type MarketEarnings = {
  conditionId: string;
  /** Estimated USDC earned so far in the current epoch (total_rewards − remaining). */
  epochEarningsUsdc: number;
  /** How much of the reward pool remains for this epoch. */
  remainingRewardAmount: number;
  ratePerDay: number;
};

// ─── Skipped Market Info ─────────────────────────────────────────

export type SkippedMarket = {
  conditionId: string;
  title: string;
  rewardScore: number;
  ratePerDay: number;
  competitiveness: number;
  /** 24-hour trading volume in USDC. */
  volume24h?: number;
  depthBidUsdc?: number;
  depthAskUsdc?: number;
  fillRisk?: number;
  recentFillRisk?: number;
  marketShareFactor?: number;
  compositeScore?: number;
  shieldUsdc?: number;
  reason: "capital_too_low" | "starts_too_soon" | "no_event_schedule" | "spread_too_narrow" | "sv_too_high" | "no_depth_room" | "low_competitiveness" | "clob_failed" | "token_ids" | "no_min_size" | "insufficient_bid_depth" | "midpoint_out_of_range" | "high_maker_fee" | "thin_dump_book";
  /** For capital_too_low: the minimum order size required. */
  minOrderSize?: number;
  /** For capital_too_low: the minimum capitalPerMarket needed to trade this market. */
  capitalNeeded?: number;
  /** For sv_too_high: the computed s/v ratio that exceeded the threshold. */
  svRatio?: number;
  /** For spread_too_narrow: the rewardsMaxSpread value in price units (post-÷100). */
  rewardsMaxSpread?: number;
  /** For high_maker_fee: the actual maker fee rate in basis points. */
  makerFeeRate?: number;
  /** ISO 8601 event start time from the CLOB market, if available. */
  eventStartTime?: string | null;
  /**
   * For clob_failed: the specific failure message from the CLOB fetch
   * (e.g. "HTTP 404", "HTTP 503", "schema: neg_risk — Invalid", network timeout).
   * Shown as outcomeDetail in the dashboard so the source of each failure is
   * visible without requiring log inspection.
   */
  clobError?: string;
};

export type FetchMarketConfigsResult = {
  configs: LpMarketConfig[];
  /** Markets that passed pre-CLOB filters but were rejected in buildConfig. */
  skipped: SkippedMarket[];
};

// ─── Adapter ─────────────────────────────────────────────────────────

export type HttpRewardsAdapterDeps = {
  apiConfig: { clobUrl: string };
  clobAdapter: HttpClobAdapter;
  /** USDC allocated per market; used to compute maxPosition in each config. */
  capitalPerMarket: number;
  /** Minimum daily reward pool (USDC) — markets below this are skipped. */
  minRatePerDay: number;
  /**
   * Optional tag slug whitelist. When set, only markets belonging to one of
   * these categories are fetched. Passed as repeatable `tag_slug` query params.
   * When undefined, the API returns all reward-eligible markets.
   */
  allowedTagSlugs?: string[] | undefined;
  /**
   * Skip markets whose event starts within this many milliseconds from now.
   * Derived from `skipMarketsStartingWithinHours` in RewardScannerConfig.
   * When undefined, only already-started markets are skipped.
   */
  skipMarketsStartingWithinMs?: number | undefined;
  /**
   * Minimum viable max-incentive-spread in price units (0–1).
   * Markets with rewardsMaxSpread (after ÷100) below this are skipped.
   * When undefined, no viability floor is applied.
   */
  minRewardsMaxSpread?: number | undefined;
  /**
   * Maximum expected s/v ratio for market selection.
   * With book-anchored pricing (ticksBehind = 0, placing AT best bid/ask):
   *   totalSpread = marketSpread (no tick padding)
   *   s/v         = (marketSpread / 2) / v
   * Markets above this threshold earn negligible rewards. Default: 0.80.
   * Score at 0.80 = ((1 - 0.80))^2 = 0.04 — effectively zero.
   */
  maxExpectedSvRatio?: number | undefined;
  /**
   * Minimum market_competitiveness required to add a market.
   * Markets at or near the floor (0.01) have essentially no other LPs —
   * thin books with high adverse selection risk. When undefined, no minimum
   * is enforced.
   */
  minCompetitiveness?: number | undefined;
  /**
   * When true, skip the capital_too_low guard so markets are not rejected
   * due to capitalPerMarket being below the minOrderSize threshold.
   * Set to true only for low-capital testing. Default: false.
   */
  bypassMinOrderSizeCheck: boolean;
  /**
   * Fraction of the market's 24h volume used as the BUY-side depth shield.
   * Markets where this threshold can't be met are skipped during scanning.
   * When 0, the depth-shield filter is disabled. Default: 0.
   */
  depthShieldMultiplier?: number | undefined;
  /**
   * Floor for the depth shield in USDC, used when volume × multiplier is too small.
   * Default: 0.
   */
  depthShieldMinUsdc?: number | undefined;
  /**
   * Maximum maker fee rate in basis points to accept. Markets with a higher
   * maker_base_fee are skipped — the fee erodes fill P&L and makes the LP
   * strategy unprofitable on any adverse fill.
   * Typical reward markets: 0 bps. Avoid anything above ~50 bps.
   * When undefined, no cap is applied.
   */
  maxMakerFeeBps?: number | undefined;
  /**
   * Weight for recent-activity fill risk in the composite score denominator.
   * recentFillRisk = p90(notional of last 50 trades) / shieldUsdc
   * compositeScore = rewardScore / (1 + fillRisk + recentFillRiskWeight × recentFillRisk)
   * Default: 1.0 (equal weight to structural fill risk).
   */
  recentFillRiskWeight?: number | undefined;
  /**
   * Maximum acceptable slippage for a dump FAK SELL, as a fraction of the fill price.
   * Used at scan time to pre-filter markets where the bid book is too thin to
   * safely dump a position: if the best bid level is the ONLY meaningful level
   * (no second level within maxDumpSlippage of bestBid), the market is skipped.
   *
   * Must match the value passed to the fill-handler-engine so that the scan-time
   * check and the runtime dump guard use the same tolerance.
   *
   * When undefined, the dump liquidity check is disabled.
   */
  maxDumpSlippage?: number | undefined;
  log: LogAdapter;
};

export type HttpRewardsAdapter = {
  /**
   * Fetch reward-eligible markets and return fully-formed LpMarketConfig objects
   * sorted by rewardScore descending.
   *
   * Two-phase pipeline:
   *
   * Phase 1 — Fetch all pages, cheap pre-CLOB filtering:
   *   1. Paginate GET /rewards/markets/multi with tag_slug category filter.
   *   2. Per-item Zod validation — bad entries are skipped, not thrown.
   *   3. Filter: rate >= minRatePerDay, midpoint in [0.10, 0.90].
   *   4. Early pagination exit when the last rate on a page drops below
   *      minRatePerDay (API returns rate-sorted DESC so later pages are worse).
   *   5. Sort ALL collected candidates by rewardScore DESC — globally optimal
   *      pick instead of page-order-dependent first-N selection.
   *
   * Phase 2 — CLOB-enrich top candidates, apply post-CLOB filters:
   *   6. Take top (maxCandidates × 2) as a buffer to absorb rejections.
   *   7. CLOB-enrich the buffer in parallel (GET /markets/:id — fetches
   *      game_start_time, neg_risk, neg_risk_market_id, token IDs).
   *   8. Apply buildConfig filters: event start time, spread viability,
   *      capital vs minOrderSize, token ID resolution.
   *   9. Return the first maxCandidates valid configs (already in
   *      rewardScore order from step 5), plus a list of skipped markets
   *      with reasons — surfaced through ScannerRunEvent for UI warnings.
   *
   * Markets are skipped (not errored) when:
   *   - Zod validation fails
   *   - ratePerDay < minRatePerDay
   *   - midpointPrice missing, zero, or outside [0.10, 0.90]
   *   - Event already started or starting within skipMarketsStartingWithinMs
   *   - rewardsMaxSpread below minRewardsMaxSpread viability floor
   *   - Capital too low to meet minimum order size
   *   - YES/NO token IDs unresolvable from both rewards and CLOB responses
   *   - CLOB fetch fails entirely
   */
  /**
   * @param activeMarketIds
   *   Optional set of condition IDs for markets that are currently active
   *   (i.e. we already have an open order in the book). When provided,
   *   `computeMarketShareFactor` uses `ourQ / existingQ` for those markets
   *   (our contribution is already in `existingQ`) instead of the
   *   `ourQ / (existingQ + ourQ)` formula used for fresh entrants.
   *   Pass `undefined` or omit when unknown (e.g. in tests).
   */
  fetchMarketConfigs(activeMarketIds?: ReadonlySet<string>): Promise<FetchMarketConfigsResult>;

  /**
   * Fetch current reward earnings estimate for a specific market.
   * Uses GET /rewards/markets/{condition_id}.
   */
  fetchMarketEarnings(conditionId: string): Promise<MarketEarnings | undefined>;
};

export function createHttpRewardsAdapter({
  apiConfig,
  clobAdapter,
  capitalPerMarket,
  minRatePerDay,
  allowedTagSlugs,
  skipMarketsStartingWithinMs,
  minRewardsMaxSpread,
  maxExpectedSvRatio,
  minCompetitiveness,
  bypassMinOrderSizeCheck,
  depthShieldMultiplier = 0,
  depthShieldMinUsdc = 0,
  maxMakerFeeBps,
  recentFillRiskWeight = 1,
  maxDumpSlippage,
  log,
}: HttpRewardsAdapterDeps): HttpRewardsAdapter {
  const baseUrl = apiConfig.clobUrl;

  // ─── Recent trade activity ────────────────────────────────────────

  /**
   * Fetch the last 50 public trades for a market and return the p90 notional
   * (size × price). Used to compute recentFillRisk: how large are typical trades
   * right now relative to the depth shield?
   *
   * Uses data-api.polymarket.com (public, no auth). Returns 0 on any error so a
   * transient API failure doesn't penalise markets — the structural fillRisk term
   * still contributes signal.
   */
  async function fetchRecentP90Notional(conditionId: string): Promise<number> {
    try {
      const url = `https://data-api.polymarket.com/trades?market=${encodeURIComponent(conditionId)}&limit=50`;
      const res = await fetch(url);
      if (!res.ok) return 0;
      const json = (await res.json()) as unknown;
      if (!Array.isArray(json) || json.length === 0) return 0;

      const notionals = (json as Array<{ size?: number | string; price?: number | string }>)
        .filter((t) => t.size !== undefined && t.price !== undefined)
        .map((t) => {
          const size = typeof t.size === "number" ? t.size : parseFloat(String(t.size));
          const price = typeof t.price === "number" ? t.price : parseFloat(String(t.price));
          return size * price;
        })
        .filter((n) => isFinite(n) && n > 0);

      if (notionals.length === 0) return 0;

      const sorted = [...notionals].sort((a, b) => a - b);
      const p90idx = Math.floor(sorted.length * 0.9);
      return sorted[p90idx] ?? sorted[sorted.length - 1] ?? 0;
    } catch {
      return 0;
    }
  }

  // ─── HTTP helpers ─────────────────────────────────────────────────

  async function fetchPage(url: string): Promise<z.output<typeof paginatedRewardMarketsSchema>> {
    const response = await fetch(url, {
      headers: { "Content-Type": "application/json" },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status.toString()} from rewards API: ${response.statusText}`);
    }
    return paginatedRewardMarketsSchema.parse(await response.json());
  }

  function parseMarket(raw: unknown): RewardMarket | undefined {
    const result = rewardMarketRawSchema.safeParse(raw);
    if (!result.success) {
      log.warn({ issues: result.error.issues }, "Skipping market — Zod validation failed");
      return undefined;
    }
    const { rewards_config: _, ...market } = result.data;
    return market;
  }

  // ─── Config builder ───────────────────────────────────────────────

  type BuildResult =
    | { ok: true; config: LpMarketConfig }
    | { ok: false; skip: SkippedMarket };

  type BookData = { yesBook?: Orderbook };

  function computeDepthMetrics(
    bookData: BookData | undefined,
    rewardsMaxSpread: number,
    tickSize: number,
  ): { depthBidUsdc: number; depthAskUsdc: number } {
    if (!bookData?.yesBook) return { depthBidUsdc: 0, depthAskUsdc: 0 };
    const { bids, asks } = bookData.yesBook;
    // Depth within the rewards zone — consistent with what the shield walk measures.
    const depthBidUsdc = computeZoneBidDepthUsdc(bids, asks, rewardsMaxSpread, tickSize);
    const depthAskUsdc = computeZoneAskDepthUsdc(asks, bids, rewardsMaxSpread, tickSize);
    return { depthBidUsdc, depthAskUsdc };
  }

  /**
   * Check whether the BUY-side depth shield can be satisfied within the
   * rewards zone. Delegates to the pure depth-shield module, adapting the
   * flat CLOB snapshot array to the generic DepthLookup interface.
   *
   * When `botOrder` is provided, the bot's own resting BUY order is stripped
   * from the bid book before the depth walk. Our order anchors our position in
   * the FIFO queue but does not itself constitute external shield depth — if
   * we are the only bidder at a price level, there is no one behind us to
   * absorb a fill, so the shield check would be misleading.
   */
  function canSatisfyBidShield(
    bookData: BookData | undefined,
    rewardsMaxSpread: number,
    tickSize: number,
    volume24h: number,
    botOrder?: { price: number; remainingSize: number },
  ): boolean {
    const shieldUsdc = computeShieldThreshold(volume24h, depthShieldMultiplier, depthShieldMinUsdc);
    if (shieldUsdc <= 0) return true;
    const rawBids = bookData?.yesBook?.bids;
    if (!rawBids || rawBids.length === 0) return false;

    // Strip the bot's own resting BUY order from the depth walk.
    // External depth behind our order is what protects us — our own order
    // evaporates the moment it is filled and cannot shield anything.
    const bids: ReadonlyArray<OrderbookLevel> = botOrder !== undefined
      ? stripBotBuyOrder(rawBids, botOrder.price, botOrder.remainingSize)
      : rawBids;
    if (bids.length === 0) return false;

    const bestBid = bids[0]!.price;
    // Use the real best ask from the book. Approximating as bestBid + 1 tick is
    // wrong for wide-spread markets (e.g. bid 6¢, ask 72¢) — it inflates
    // rewardsBoundaryTicks and lets markets through that have no depth in the
    // actual rewards zone.
    const asks = bookData?.yesBook?.asks ?? [];
    const bestAsk = asks.length > 0 ? asks[0]!.price : bestBid + tickSize;

    const lookup = lookupFromArray(bids, tickSize);
    return canSatisfyBidShieldPure(bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
  }

  function buildConfig(
    market: RewardMarket,
    clobMarket: ClobMarket | undefined,
    /** Failure message from getMarket when clobMarket is undefined. */
    clobError: string | undefined,
    bookData: BookData | undefined,
    recentP90Notional: number,
    activeMarketIds: ReadonlySet<string> | undefined,
    /**
     * Bot's current open BUY orders keyed by YES token ID.
     * Used to strip our own order from the bid book before the dump-liquidity
     * check — after a fill our order is consumed, so it must not be counted
     * as available dump liquidity.
     */
    activeBuyOrders: ReadonlyMap<string, { price: number; remainingSize: number }>,
  ): BuildResult {
    // volume24h is guaranteed defined here — Phase 2 filtered markets without it.
    const volume24h = market.volume24h!;
    // Use clobMarket tickSize when available; fall back to 0.01 (most common on Polymarket).
    const tickSizeForDepth = clobMarket?.tickSize ?? 0.01;

    // Extract live bid/ask from the fetched CLOB book snapshot.
    // These are the ONLY source for spread-based guards (sv_too_high / no_depth_room).
    // The rewards API `marketSpread` field is intentionally never used for these checks
    // because it can lag by minutes — stale data would let wide-spread markets stay
    // active while the order-manager silently suppresses their orders.
    // If the book is unavailable we cannot assess spread safety, so we skip.
    const liveBestBid = bookData?.yesBook?.bids?.[0]?.price;
    const liveBestAsk = bookData?.yesBook?.asks?.[0]?.price;
    const liveMarketSpread =
      liveBestBid !== undefined && liveBestAsk !== undefined
        ? liveBestAsk - liveBestBid
        : undefined;

    const { depthBidUsdc, depthAskUsdc } = computeDepthMetrics(
      bookData,
      market.rewardsMaxSpread / 100, // convert % → price units (0–1), same as canSatisfyBidShield
      tickSizeForDepth,
    );
    // Structural fill risk: 24h aggregate volume vs. BUY-side book depth.
    const fillRisk = volume24h / (depthBidUsdc + 1);
    // Current-activity fill risk: how large are recent trades relative to the shield?
    const shieldUsdc = computeShieldThreshold(volume24h, depthShieldMultiplier, depthShieldMinUsdc);
    const recentFillRisk = shieldUsdc > 0 ? recentP90Notional / shieldUsdc : 0;

    // ── Market-share factor ───────────────────────────────────────────
    // Estimates our fraction of the LP reward pool using the actual
    // S(v,s) = ((v−s)/v)² × size scoring formula from the rewards spec.
    //
    // Delegates to computeMarketShareFactor in the pure depth-shield module,
    // which uses shieldedBidPrice to find the actual placement price (not just
    // best bid). Falls back to 1 when the live book is absent — the sv_too_high
    // guard would have already skipped such a market in practice.
    const bidsForShare = bookData?.yesBook?.bids;
    const asksForShare = bookData?.yesBook?.asks ?? [];
    // When we already have an open order in this market, our Q is already counted
    // inside bidExistingQ (it's part of the book). Use ourQ / totalQ for active
    // markets and ourQ / (totalQ + ourQ) for fresh entrants.
    const orderAlreadyInBook = activeMarketIds?.has(market.conditionId) ?? false;
    const marketShareFactor =
      bidsForShare && liveBestBid !== undefined && liveBestAsk !== undefined
        ? computeMarketShareFactor(
            bidsForShare,
            asksForShare,
            liveBestBid,
            liveBestAsk,
            tickSizeForDepth,
            market.rewardsMaxSpread / 100, // convert % → price units
            shieldUsdc,
            capitalPerMarket,
            orderAlreadyInBook,
          )
        : 1; // no book — sv_too_high would have skipped if spread unsafe

    const compositeScore =
      (market.rewardScore * marketShareFactor) /
      (1 + fillRisk + recentFillRiskWeight * recentFillRisk);

    const baseSkip = {
      conditionId: market.conditionId,
      title: market.question,
      rewardScore: market.rewardScore,
      ratePerDay: market.ratePerDay,
      competitiveness: market.competitiveness,
      volume24h,
      depthBidUsdc,
      depthAskUsdc,
      fillRisk,
      recentFillRisk,
      marketShareFactor,
      compositeScore,
      shieldUsdc,
    } as const;

    if (clobMarket === undefined) {
      log.warn(
        { conditionId: market.conditionId, clobError },
        "Skipping market — CLOB fetch failed or market not found",
      );
      return {
        ok: false,
        skip: { ...baseSkip, reason: "clob_failed", ...(clobError !== undefined && { clobError }) },
      };
    }

    // rewardsMinSize is guaranteed defined here — Phase 2 filtered markets without it.
    const rewardsMinSize = market.rewardsMinSize!;

    // Once we have clobMarket, extend baseSkip with event start time and min order
    // size so the debug table can show these fields for all skipped markets.
    const clobBaseSkip = {
      ...baseSkip,
      eventStartTime: clobMarket.gameStartTime,
      minOrderSize: rewardsMinSize,
      // Carry the max spread for every skip so the scanner UI can display it.
      rewardsMaxSpread: market.rewardsMaxSpread / 100,
    } as const;

    // Prefer rewards API token IDs (already filtered), fall back to CLOB
    const yesTokenId = market.yesTokenId ?? clobMarket.yesTokenId;
    const noTokenId = market.noTokenId ?? clobMarket.noTokenId;
    if (!yesTokenId || !noTokenId) {
      log.warn(
        { conditionId: market.conditionId },
        "Skipping market — cannot resolve YES/NO token IDs",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "token_ids" } };
    }

    const mid = market.midpointPrice;
    if (mid === undefined || mid <= 0) {
      const midpointClobError =
        mid === undefined
          ? "midpoint price missing from rewards API"
          : `midpoint price invalid (${mid.toString()})`;
      return { ok: false, skip: { ...clobBaseSkip, reason: "clob_failed", clobError: midpointClobError } };
    }

    // Guard: skip markets whose midpoint is outside the safe quoting range [0.10, 0.90].
    // The LP spread engine enforces the same range — markets outside it create
    // asymmetric payoff risk and the spread engine will silently refuse to quote them.
    if (!isMidpointSafeToQuote(mid)) {
      log.debug(
        { conditionId: market.conditionId, title: market.question, mid },
        "Skipping market — midpoint outside safe quoting range [0.10, 0.90]",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "midpoint_out_of_range" } };
    }

    // Guard: skip markets with too little LP competition.
    // Very low competitiveness (near the 0.01 floor) means essentially no other
    // LPs are quoting — thin books with high adverse selection risk. The inflated
    // rewardScore (ratePerDay / 0.01) makes these look attractive but the risk
    // outweighs the reward.
    if (!isCompetitivenessAcceptable(market.competitiveness, minCompetitiveness)) {
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          competitiveness: market.competitiveness,
          minCompetitiveness,
        },
        "Skipping market — competitiveness below minimum threshold",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "low_competitiveness" } };
    }

    // Guard: skip markets where our capital can't fill even one minimum-sized
    // order at the worst price in our quoted range [0.10, 0.90].
    // Worst-case cost per token = 0.90 (BUY at 0.90, or SELL where cost = 1 − ask ≤ 0.90).
    // Skipped when bypassMinOrderSizeCheck = true (low-capital testing mode).
    const capitalCheck = checkCapitalSufficiency(capitalPerMarket, rewardsMinSize, bypassMinOrderSizeCheck);
    if (!capitalCheck.ok) {
      log.warn(
        {
          conditionId: market.conditionId,
          title: market.question,
          minOrderSize: rewardsMinSize,
          worstCaseTokens: Math.floor(capitalPerMarket / 0.90),
          capitalPerMarket,
          capitalNeeded: capitalCheck.capitalNeeded,
        },
        "Skipping market — capital too low to meet minimum order size",
      );
      return {
        ok: false,
        skip: {
          ...clobBaseSkip,
          reason: "capital_too_low",
          minOrderSize: rewardsMinSize,
          capitalNeeded: capitalCheck.capitalNeeded,
        },
      };
    }

    // Guard: skip long-term markets with no scheduled event.
    // Our strategy depends on knowing the event start time for pre-game exit
    // and phase transitions. Markets without game_start_time (e.g. tournament
    // winner props, futures) would sit indefinitely, accumulating fill risk.
    // Extract to a local so TypeScript narrows the type to `string` for the
    // subsequent isEventNotStartingTooSoon call.
    const gameStartTime = clobMarket.gameStartTime;
    if (!isEventScheduled(gameStartTime)) {
      log.debug(
        { conditionId: market.conditionId, title: market.question },
        "Skipping market — no game_start_time (long-term / futures market)",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "no_event_schedule" } };
    }

    // Guard: skip markets that start too soon (or have already started).
    // gameStartTime is narrowed to `string` here by the type predicate above.
    if (!isEventNotStartingTooSoon(gameStartTime, skipMarketsStartingWithinMs ?? 0)) {
      const msUntilStart = new Date(gameStartTime).getTime() - Date.now();
      const threshold = skipMarketsStartingWithinMs ?? 0;
      log.debug(
        {
          conditionId: market.conditionId,
          gameStartTime,
          hoursUntilStart: (msUntilStart / (1000 * 60 * 60)).toFixed(1),
          thresholdHours: (threshold / (1000 * 60 * 60)).toFixed(0),
        },
        msUntilStart <= 0
          ? "Skipping market — event has already started"
          : "Skipping market — event starts too soon",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "starts_too_soon" } };
    }

    // Guard: skip markets whose max incentive spread is too narrow to quote viably.
    // Defense-in-depth: Phase 2 also checks this; here we reuse the same pure
    // function so both phases are guaranteed to use identical arithmetic.
    if (!isRewardsMaxSpreadAcceptable(market.rewardsMaxSpread, minRewardsMaxSpread)) {
      const spreadDecimal = market.rewardsMaxSpread / 100;
      log.debug(
        {
          conditionId: market.conditionId,
          rewardsMaxSpreadPct: market.rewardsMaxSpread,
          minRewardsMaxSpreadPct: minRewardsMaxSpread !== undefined ? (minRewardsMaxSpread * 100).toFixed(2) : undefined,
        },
        "Skipping market — max incentive spread below viability floor",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "spread_too_narrow", rewardsMaxSpread: spreadDecimal } };
    }

    // Guard: skip markets where the expected s/v under book-anchored pricing
    // would be too high to earn meaningful rewards.
    //
    // With ticksBehind = 0 (placing AT best bid/ask):
    //   totalSpread = marketSpread  (no tick padding)
    //   s/v         = (marketSpread / 2) / v
    //
    // Score at s/v: ((1 - s/v))^2. At s/v = 0.80 → score = 0.04 ≈ zero.
    //
    // Prefers the live CLOB book spread (fetched in Phase 3) over the rewards
    // API snapshot. This means already-active markets that are currently
    // wide-spread will be correctly evicted on the next scan cycle rather
    // than staying alive while the order-manager suppresses their orders.
    {
      const svThreshold = maxExpectedSvRatio ?? 0.80;
      const v = market.rewardsMaxSpread / 100; // convert % → decimal price units
      const tick = clobMarket.tickSize;

      if (v > 0) {
        // Require live book spread — no fallback to stale API snapshot.
        if (liveMarketSpread === undefined) {
          log.debug(
            { conditionId: market.conditionId, title: market.question },
            "Skipping market — live book unavailable, cannot assess s/v",
          );
          return { ok: false, skip: { ...clobBaseSkip, reason: "sv_too_high" } };
        }

        if (!isSvRatioAcceptable(liveMarketSpread, v, svThreshold)) {
          const svRatio = computeExpectedSvRatio(liveMarketSpread, v);
          const score = svRatio >= 1 ? 0 : Math.pow(1 - svRatio, 2);
          log.debug(
            {
              conditionId: market.conditionId,
              title: market.question,
              expectedSv: svRatio.toFixed(3),
              svThreshold,
              liveSpread: liveMarketSpread.toFixed(4),
              tick,
              v: v.toFixed(4),
              estimatedScore: score.toFixed(4),
            },
            "Skipping market — expected s/v too high for meaningful rewards",
          );
          return { ok: false, skip: { ...clobBaseSkip, reason: "sv_too_high", svRatio } };
        }
      }
    }

    // Guard: skip markets where depth shielding is geometrically impossible.
    //
    // Depth shielding works by stepping back from the best bid/ask by some
    // number of ticks until there's enough queued depth to shield our order.
    // The number of ticks we can step back is bounded by the rewards zone:
    //
    //   maxTicksBack = rewardsBoundaryTicks(bestBid, bestAsk, tick, v)
    //
    // If maxTicksBack = 0, we must place exactly at best bid/ask — first in
    // the FIFO queue with zero fill protection. Incompatible with our strategy.
    //
    // Prefers live CLOB book prices (fetched in Phase 3) so that already-active
    // markets where the spread has widened are evicted on the next scan.
    {
      const v = market.rewardsMaxSpread / 100;
      const tick = clobMarket.tickSize;

      // Require live book prices — no fallback to stale API snapshot.
      if (v > 0 && tick > 0 && liveBestBid !== undefined && liveBestAsk !== undefined) {
        // Use the pure rewardsBoundaryTicks — identical to what the shield walk
        // uses at runtime, so this pre-filter is exactly consistent with runtime.
        const maxTicksBack = rewardsBoundaryTicks(liveBestBid, liveBestAsk, tick, v);

        if (maxTicksBack === 0) {
          log.debug(
            {
              conditionId: market.conditionId,
              title: market.question,
              v: v.toFixed(4),
              liveSpread: liveMarketSpread!.toFixed(4),
              tick,
            },
            "Skipping market — no room to step back within rewards zone (depth shielding impossible)",
          );
          return {
            ok: false,
            skip: {
              ...clobBaseSkip,
              reason: "no_depth_room",
              svRatio: liveMarketSpread! / (2 * v), // re-use svRatio field for context
            },
          };
        }
      }
    }

    // Guard: skip markets where the BUY-side depth shield can't be satisfied
    // within the rewards zone. Uses the actual CLOB book snapshot to walk the
    // bid side and check if cumulative USDC meets the volume-based shield threshold.
    //
    // Strip the bot's own resting BUY order before the depth walk so that our
    // own order is never counted as external shield depth (it disappears the
    // moment it is filled). This mirrors the same strip applied to the dump
    // liquidity check below, and fixes the Houkes/Kolar incident where the
    // scanner saw ~$3,500 at 48¢ — nearly all of which was the bot's own order.
    const botOrderForShield = activeBuyOrders.get(yesTokenId);
    if (!canSatisfyBidShield(bookData, market.rewardsMaxSpread / 100, clobMarket.tickSize, volume24h, botOrderForShield)) {
      const shieldUsdc = Math.max(volume24h * depthShieldMultiplier, depthShieldMinUsdc);
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          depthShieldUsdc: Math.round(shieldUsdc),
          volume24h: Math.round(volume24h),
          tickSize: clobMarket.tickSize,
          rewardsMaxSpread: (market.rewardsMaxSpread / 100).toFixed(4),
        },
        "Skipping market — insufficient BUY-side depth within rewards zone to satisfy shield",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "insufficient_bid_depth" } };
    }

    // Guard: skip markets whose bid book is too thin to safely dump a fill.
    //
    // When a BUY LP order is filled, the bot immediately places a FAK SELL
    // into the bid side to exit. The fill consumes the best bid level — so the
    // dump must find liquidity in the REMAINING bids. If the next distinct bid
    // level is more than maxDumpSlippage below the best bid, the runtime dump
    // guard will abort and fall back to ASK-only quoting, which is fine as a
    // last resort but means we entered a market knowing we can't exit cleanly.
    //
    // This pre-filter skips such markets at selection time so we never enter
    // a position we can't dump at a reasonable price.
    //
    // Uses the same maxDumpSlippage value as the runtime selectDumpPrice guard
    // so the scan-time and runtime checks are exactly consistent.
    if (maxDumpSlippage !== undefined && bookData?.yesBook) {
      const { bids } = bookData.yesBook;

      // Strip our own BUY order from the book before the dump check.
      // When a fill occurs our resting order is consumed — it is not available
      // to dump into. If our order was the only liquidity at its price level,
      // that level disappears after the fill.
      const botOrder = activeBuyOrders.get(yesTokenId);
      const bidsForDumpCheck = botOrder
        ? stripBotBuyOrder(bids, botOrder.price, botOrder.remainingSize)
        : bids;

      // Estimate the expected fill size for the size guard:
      //   • If we already have a resting order, use its exact remaining size.
      //   • Otherwise estimate from capitalPerMarket / bestBid (conservative:
      //     the order-manager places Math.floor(capital / bidPrice) tokens).
      const bestBidForSizeEst = bidsForDumpCheck[0]?.price;
      const minRequiredSize: number | undefined = botOrder !== undefined
        ? botOrder.remainingSize
        : bestBidForSizeEst !== undefined && bestBidForSizeEst > 0
          ? Math.floor(capitalPerMarket / bestBidForSizeEst)
          : undefined;

      if (!hasSufficientDumpLiquidity(bidsForDumpCheck, maxDumpSlippage, minRequiredSize)) {
        const bestBid = bidsForDumpCheck[0]?.price;
        const nextDistinctBid = bidsForDumpCheck.find((b) => b.price < (bestBid ?? 0))?.price;
        const rawMinDumpPrice = bestBid !== undefined ? bestBid * (1 - maxDumpSlippage) : undefined;
        const availableSizeAboveFloor = rawMinDumpPrice !== undefined
          ? bidsForDumpCheck.filter((b) => b.price >= rawMinDumpPrice).reduce((s, b) => s + b.size, 0)
          : undefined;
        log.debug(
          {
            conditionId: market.conditionId,
            title: market.question,
            bestBid: bestBid?.toFixed(4),
            nextDistinctBid: nextDistinctBid?.toFixed(4),
            minDumpPrice: rawMinDumpPrice?.toFixed(4),
            maxDumpSlippage,
            botOrderStripped: botOrder !== undefined,
            botOrderPrice: botOrder?.price.toFixed(4),
            minRequiredSize,
            availableSizeAboveFloor: availableSizeAboveFloor?.toFixed(2),
          },
          "Skipping market — bid book too thin for safe dump after a fill",
        );
        return { ok: false, skip: { ...clobBaseSkip, reason: "thin_dump_book" } };
      }
    }

    // Guard: skip markets with an excessive maker fee. A fill at, say, 1000 bps
    // (10%) turns any LP profit into a guaranteed loss and makes dump orders
    // prohibitively expensive. Most legitimate reward markets carry 0 bps.
    if (!isMakerFeeAcceptable(clobMarket.makerFeeRate, maxMakerFeeBps)) {
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          makerFeeRate: clobMarket.makerFeeRate,
          maxMakerFeeBps,
        },
        "Skipping market — maker fee exceeds maximum allowed",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "high_maker_fee", makerFeeRate: clobMarket.makerFeeRate } };
    }

    const maxPosition = Math.ceil((capitalPerMarket / mid) * 3);

    const base = {
      title: market.question,
      marketId: market.conditionId,
      yesTokenId,
      noTokenId,
      minOrderSize: market.rewardsMinSize!,
      // API returns rewardsMaxSpread as a percentage (e.g. 4.5 = 4.5%).
      // calcLpSpread expects it in price units (0–1), so divide by 100.
      rewardsMaxSpread: market.rewardsMaxSpread / 100,
      ratePerDay: market.ratePerDay,
      competitiveness: market.competitiveness,
      rewardScore: market.rewardScore,
      maxPosition,
      eventStartTime: clobMarket.gameStartTime,
      // Maker fee rate in bps — must match the signed order or exchange rejects it.
      // LP reward markets are almost always 0; carry the real value from the CLOB.
      makerFeeRate: clobMarket.makerFeeRate,
      volume24h,
      depthBidUsdc,
      depthAskUsdc,
      fillRisk,
      recentFillRisk,
      marketShareFactor,
      compositeScore,
      shieldUsdc,
    };

    const config: LpMarketConfig = clobMarket.negRisk
      ? {
          ...base,
          negRisk: true,
          negRiskMarketID: clobMarket.negRiskMarketId ?? market.conditionId,
        }
      : { ...base, negRisk: false };

    return { ok: true, config };
  }

  // ─── Public Methods ───────────────────────────────────────────────

  async function fetchMarketConfigs(activeMarketIds?: ReadonlySet<string>): Promise<FetchMarketConfigsResult> {
    log.info({}, "Fetching market configs...");

    // ── Phase 1: collect all pre-CLOB candidates ─────────────────────
    // Each tag slug is queried independently so results stay rate-sorted DESC,
    // which is required for the early-exit optimisation to work correctly.
    // Combining multiple tag_slug params in a single request breaks the sort
    // order (the API returns them tag-by-tag, not globally sorted), causing
    // the early-exit to fire on page 1 and miss all high-rate markets.
    //
    // When allowedTagSlugs is undefined we make one unfiltered call, which
    // returns all reward-eligible markets regardless of category.

    const tagsToQuery: Array<string | undefined> =
      allowedTagSlugs !== undefined && allowedTagSlugs.length > 0
        ? allowedTagSlugs
        : [undefined];

    const allCandidates: RewardMarket[] = [];
    const seenConditionIds = new Set<string>(); // deduplicate across tag queries

    for (const tagSlug of tagsToQuery) {
      let cursor: string | undefined;

      do {
        const params = new URLSearchParams({
          page_size: "100",
          order_by: "rate_per_day",
          position: "DESC",
        });
        if (cursor !== undefined) params.set("next_cursor", cursor);
        if (tagSlug !== undefined) params.append("tag_slug", tagSlug);

        let page: z.output<typeof paginatedRewardMarketsSchema>;
        try {
          page = await fetchPage(`${baseUrl}/rewards/markets/multi?${params.toString()}`);
        } catch (err: unknown) {
          log.error({ error: err, cursor, tagSlug }, "Failed to fetch rewards page — aborting tag");
          break;
        }

        let lastRateOnPage = Infinity;

        for (const raw of page.data) {
          const market = parseMarket(raw);
          if (market === undefined) continue;

          lastRateOnPage = market.ratePerDay;

          if (market.ratePerDay < minRatePerDay) continue;

          // Do NOT pre-filter by midpoint here — the rewards API frequently
          // omits token prices, so midpointPrice is undefined for many valid
          // markets (esports, tennis, etc.). The midpoint validity check runs
          // in buildConfig using reliable CLOB data instead.

          if (!seenConditionIds.has(market.conditionId)) {
            seenConditionIds.add(market.conditionId);
            allCandidates.push(market);
          }
        }

        log.debug(
          { tagSlug: tagSlug ?? "all", pageCount: page.count, candidatesSoFar: allCandidates.length, cursor: cursor ?? "first" },
          "Processed rewards page",
        );

        // Results are rate-sorted DESC per tag: once the last item on a page
        // is below the threshold, every subsequent page will also be below it.
        if (lastRateOnPage < minRatePerDay) {
          log.debug({ tagSlug: tagSlug ?? "all", lastRateOnPage }, "Rate dropped below minRatePerDay — stopping pagination for tag");
          break;
        }

        cursor = page.next_cursor === "LTE=" ? undefined : page.next_cursor;
      } while (cursor !== undefined);
    }

    // ── Phase 2: cheap pre-CLOB filters + rank ───────────────────────
    // Apply every filter that can be evaluated from rewards API data alone,
    // so CLOB enrichment only happens on the smallest viable subset.
    //
    // Filters applied here (no CLOB needed):
    //   • minCompetitiveness — rewards API provides market_competitiveness
    //   • minRewardsMaxSpread — rewards API provides rewards_max_spread
    //   • rewardEndDate in the past — reward period already over
    //
    // Filters deferred to Phase 3 (require CLOB data):
    //   • midpoint in [0.10, 0.90] — prices often missing from rewards API
    //   • skipMarketsStartingWithinMs — game_start_time only in CLOB
    //   • maxExpectedSvRatio — needs live spread + volatility from CLOB
    //   • capital vs minOrderSize — rewardsMinSize cross-checked against CLOB

    const now = Date.now();

    const cheapFiltered = allCandidates.filter((m) => {
      // Markets without a min size are not properly configured for LP rewards.
      if (!hasRewardsMinSize(m.rewardsMinSize)) return false;
      // Markets without volume data can't have fill risk computed — unknown
      // volume could hide dangerous activity, so don't treat it as zero.
      if (!hasVolumeData(m.volume24h)) return false;
      if (!isCompetitivenessAcceptable(m.competitiveness, minCompetitiveness)) return false;
      // NOTE: rewardsMaxSpread from the API is in percentage units (e.g. 4.5 = 4.5%).
      // isRewardsMaxSpreadAcceptable converts it to decimal before comparing to
      // minRewardsMaxSpread (which is in decimal price units, e.g. 0.02 = 2%).
      if (!isRewardsMaxSpreadAcceptable(m.rewardsMaxSpread, minRewardsMaxSpread)) return false;
      if (!isRewardPeriodActive(m.rewardEndDate, now)) return false;
      return true;
    });

    log.debug(
      { before: allCandidates.length, after: cheapFiltered.length },
      "Phase 2 cheap filters applied",
    );

    // Sort by rewardScore DESC. Previously used ratePerDay to avoid competitiveness
    // floor inflation (ratePerDay / 0.01 = 100× inflation), but minCompetitiveness
    // already filters those out, so rewardScore is now the correct primary key.
    cheapFiltered.sort((a, b) => b.rewardScore - a.rewardScore);

    log.info(
      { total: cheapFiltered.length },
      "All pages fetched — CLOB-enriching all candidates",
    );

    // ── Fetch bot's open BUY orders (once per scan) ──────────────────────
    // Used in Phase 3 to strip our own order from the bid book before the
    // dump-liquidity check. Our resting BUY is consumed by a fill and must
    // not be counted as available dump liquidity.
    // Keyed by YES token ID so the lookup in buildConfig is O(1).
    const activeBuyOrders = new Map<string, { price: number; remainingSize: number }>();
    try {
      const openOrders = await clobAdapter.getOpenOrders();
      for (const order of openOrders) {
        if (order.side === "BUY") {
          activeBuyOrders.set(order.tokenId, {
            price: order.price,
            remainingSize: order.originalSize - order.sizeMatched,
          });
        }
      }
      log.debug({ activeBuyOrderCount: activeBuyOrders.size }, "scanner: fetched open BUY orders for dump check");
    } catch (err) {
      // Non-fatal: fall back to uncorrected book. The runtime selectDumpPrice
      // guard remains the last line of defence.
      log.warn({ error: err }, "scanner: failed to fetch open orders — dump check will use raw book");
    }

    // ── Phase 3: CLOB-enrich in batches, apply post-CLOB filters ────────
    // All cheapFiltered candidates are enriched so compositeScore (which
    // accounts for fill risk via live order book depth) can rank the full
    // pool. We deliberately do NOT stop early — a market with lower rewardScore
    // but zero volume and deep book can easily outrank a high-rewardScore market
    // with heavy volume. Batching of CLOB_BATCH_SIZE avoids saturating the pool.
    const CLOB_BATCH_SIZE = 10;
    const configs: LpMarketConfig[] = [];
    const skipped: SkippedMarket[] = [];

    for (let i = 0; i < cheapFiltered.length; i += CLOB_BATCH_SIZE) {
      const batch = cheapFiltered.slice(i, i + CLOB_BATCH_SIZE);

      const enriched = await Promise.all(
        batch.map(async (market) => {
          // Fetch CLOB market, YES book, and recent public trades all in parallel.
          const [clobResult, recentP90Notional] = await Promise.all([
            clobAdapter.getMarket(market.conditionId),
            fetchRecentP90Notional(market.conditionId),
          ]);

          // Unpack the discriminated union so we retain the failure reason when
          // the CLOB fetch fails. clobError is undefined on success.
          const clobMarket = clobResult.ok ? clobResult.market : undefined;
          const clobError = !clobResult.ok ? clobResult.error : undefined;

          // Fetch the merged order book for depth metrics.
          // POST /books returns the full MERGED order book (both YES and NO token
          // orders unified), so a single fetch is sufficient. Fetching the NO
          // token book separately would be the complementary mirror of the same
          // data and would double-count every level in the denominator.
          let bookData: BookData | undefined;
          const yesTokenId = market.yesTokenId ?? clobMarket?.yesTokenId;
          if (yesTokenId) {
            const yesBook = await clobAdapter.getOrderbook(yesTokenId).catch(() => undefined);
            bookData = yesBook ? { yesBook } : undefined;
            // Diagnostic: log the raw bid levels returned by the CLOB for this market
            // so we can verify the snapshot is complete (not just top-level).
            if (yesBook) {
              const allBids = yesBook.bids.map((b) => `${(b.price * 100).toFixed(0)}¢×${b.size.toFixed(2)}`);
              log.debug(
                {
                  conditionId: market.conditionId,
                  title: market.question,
                  bidLevels: yesBook.bids.length,
                  askLevels: yesBook.asks.length,
                  bids: allBids,
                },
                "scanner: CLOB book snapshot",
              );
            }
          }
          return { market, clobMarket, clobError, bookData, recentP90Notional };
        }),
      );

      for (const { market, clobMarket, clobError, bookData, recentP90Notional } of enriched) {
        const result = buildConfig(market, clobMarket, clobError, bookData, recentP90Notional, activeMarketIds, activeBuyOrders);
        if (result.ok) {
          configs.push(result.config);
        } else {
          skipped.push(result.skip);
        }
      }
    }

    log.info({ built: configs.length, skipped: skipped.length }, "Market configs ready");
    return { configs, skipped };
  }

  async function fetchMarketEarnings(conditionId: string): Promise<MarketEarnings | undefined> {
    const url = `${baseUrl}/rewards/markets/${encodeURIComponent(conditionId)}`;
    try {
      const page = await fetchPage(url);
      const raw = page.data[0];
      if (raw === undefined) return undefined;

      const parsed = rewardMarketRawSchema.safeParse(raw);
      if (!parsed.success) return undefined;

      const ratePerDay = parsed.data.rewards_config.reduce(
        (sum, c) => sum + c.rate_per_day,
        0,
      );
      const remaining = parsed.data.rewards_config.reduce(
        (sum, c) => sum + (c.remaining_reward_amount ?? 0),
        0,
      );
      const total = parsed.data.rewards_config.reduce(
        (sum, c) => sum + c.total_rewards,
        0,
      );

      return {
        conditionId,
        epochEarningsUsdc: Math.max(0, total - remaining),
        remainingRewardAmount: remaining,
        ratePerDay,
      };
    } catch (err: unknown) {
      log.error({ error: err, conditionId }, "Failed to fetch market earnings");
      return undefined;
    }
  }

  return {
    fetchMarketConfigs,
    fetchMarketEarnings,
  };
}
