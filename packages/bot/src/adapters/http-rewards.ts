import type { LpMarketConfig } from "../domain/config";
import type { LogAdapter } from "../domain/log";
import type { HttpClobAdapter, ClobMarket } from "./http-clob";
import type { HttpGammaAdapter, GammaClobLikeMarket } from "./http-gamma";
import type { OrderbookLevel } from "../domain/market";
import type { Hex } from "viem";
import { z } from "zod";
import type { BookSide } from "../pure/depth-shield";
import {
  computeShieldThreshold,
  applyShieldTolerance,
  selectShieldGate,
  lookupFromArray,
  canSatisfyShield as canSatisfyShieldPure,
  computeZoneBidDepthUsdc,
  computeZoneAskDepthUsdc,
  computeMarketShareFactor,
  rewardsBoundaryTicks,
  mirrorBook,
  snapPrice,
} from "../pure/depth-shield";
import type { ShieldGateMode } from "../pure/depth-shield";
import { hasSufficientDumpLiquidity, stripBotBuyOrder } from "../pure/dump";
import { computeQueueAheadOnSide } from "../pure/queue-ahead";
import { isMidpointSafeToQuote } from "../pure/lp-spread";
import {
  hasRewardsMinSize,
  hasVolumeData,
  isRewardPeriodActive,
  checkCapitalSufficiency,
  isEventScheduled,
  isEventNotStartingTooSoon,
  resolveMarketDeadline,
} from "../pure/market-filter";
import {
  computeExpectedDailyReward,
  computeExpectedFillsPerDay,
  computeDumpCostPerDay,
  computeFeeCostPerDay,
  computeCompositeScore,
} from "../pure/rewards-estimate";
import {
  filterBidConsumingTrades,
  sumBidConsumingNotional,
  computeFillRiskQueueEatsPerHour,
  filterAskConsumingTrades,
  sumAskConsumingNotional,
  computeFillRiskQueueEatsPerHourAsk,
  type RawFillRiskTrade,
  type BidConsumingTrade,
  type AskConsumingTrade,
} from "../pure/fill-risk";

/**
 * Time window (seconds) used to compute the fill-risk rate from real public
 * trades. We paginate the data-api `/trades` endpoint until we have walked
 * back this full window. If the API truncates before we reach the cutoff
 * the market is flagged as having incomplete volume data and is skipped
 * upstream — we never extrapolate or fall back to a partial window.
 */
const FILL_RISK_WINDOW_SEC = 86400;

/**
 * Per-page size for the data-api `/trades` pagination. The endpoint
 * empirically returns up to ~1000 records per call regardless of a higher
 * `limit` value, so we batch in 1000s and walk via `offset` until the
 * oldest trade in the batch falls outside the window or the API stops
 * returning more records.
 */
const TRADES_PAGE_SIZE = 1000;

/**
 * Hard cap enforced by data-api on the `offset` parameter. Requests with
 * offset >= 4_000 return {"error":"max historical activity offset of 3000 exceeded"}.
 * The last valid page is at offset=3_000 (records 3001–4000), so the maximum
 * retrievable history is 4_000 records. If we hit this cap while the oldest
 * trade in the last batch is still inside the 24h window, we have provably
 * incomplete coverage and the caller treats the market as having no volume
 * data (filtered out — never extrapolated).
 */
const TRADES_OFFSET_CAP = 4_000;

// Historical note on retries:
//
// Earlier versions of this file implemented truncated-exponential backoff
// with full jitter on /trades to survive Cloudflare's 200-req / 10s cap.
// That machinery was necessary when the scanner fired ~200 trade fetches
// per scan in a tight burst. It was removed once two changes cut trade
// volume below the rate-limit threshold:
//
//   1. CLOB_BATCH_SIZE was lowered to 5, serialising the fan-out.
//   2. preFilter was hoisted in front of fetchTrades24h so markets
//      destined for hard rejection (midpoint_out_of_range, zone_too_narrow,
//      starts_too_soon, no_event_schedule) no longer consume a /trades
//      request.
//
// If 429s reappear in production, add retries back with the same shape
// (full jitter, honour Retry-After) — do NOT swap in narrow ±20% jitter,
// which keeps parallel retries synchronised and fails to drain the window.

// ─── fetchTrades24h (module-level for testability) ──────────────────
//
// Lifted out of `createHttpRewardsAdapter` so tests can exercise the
// pagination state machine with an injected `fetchImpl` and deterministic
// `nowSec`, without having to build a full adapter around it. The closure
// inside the adapter is a thin shim that calls through with defaults.

export type FetchTrades24hOptions = {
  /** Injectable fetch (defaults to global fetch). Test-only. */
  fetchImpl?: typeof fetch;
  /** Injectable "now" in seconds (defaults to Date.now()/1000). Test-only. */
  nowSec?: number;
  /**
   * Optional logger. When supplied, each failure mode (first-page error,
   * later-page error, non-array body) emits a warn-level record with the
   * HTTP status / thrown error / payload shape so we can diagnose why
   * `data-api.polymarket.com/trades` is refusing us in production.
   */
  log?: LogAdapter;
};

/**
 * Result of a 24h trade fetch.
 *
 * `complete: true` means one of the following held before we ran out of
 * pages:
 *   • the oldest trade in a batch was older than our 24h cutoff (we walked
 *     off the end of the window — every remaining page is older), or
 *   • the API returned fewer records than we asked for (end of history —
 *     we have literally every trade that exists for this market).
 *
 * `complete: false` means we hit the API's hard 4_000-record offset cap
 * while the oldest trade in the last batch was still inside the 24h
 * window. The caller treats this as "no volume data" — we do NOT
 * extrapolate from a partial window onto shield / fill-risk math.
 *
 * `undefined` return means the very first page failed (network error,
 * malformed response) — the market is treated as unavailable.
 */
export type Trades24hResult = {
  trades: ReadonlyArray<RawFillRiskTrade>;
  complete: boolean;
};

/**
 * Fetch all public trades for a market from data-api.polymarket.com over
 * the last `FILL_RISK_WINDOW_SEC` (24h).
 *
 * Pagination: data-api's `/trades` endpoint has no time filter — it sorts
 * newest-first and supports `offset` up to 3_000 (4_000 records total). We page in batches of
 * `TRADES_PAGE_SIZE` (1000) until one of the termination conditions fires
 * (see {@link Trades24hResult} doc for the complete vs incomplete split).
 *
 * Returns `undefined` on FIRST-page failure (data unavailable).
 */
export async function fetchTrades24h(
  conditionId: string,
  {
    fetchImpl = fetch,
    nowSec = Date.now() / 1000,
    log,
  }: FetchTrades24hOptions = {},
): Promise<Trades24hResult | undefined> {
  const cutoffSec = nowSec - FILL_RISK_WINDOW_SEC;
  const collected: RawFillRiskTrade[] = [];
  let complete = false;

  for (let offset = 0; offset < TRADES_OFFSET_CAP; offset += TRADES_PAGE_SIZE) {
    const url =
      `https://data-api.polymarket.com/trades` +
      `?market=${encodeURIComponent(conditionId)}` +
      `&limit=${TRADES_PAGE_SIZE.toString()}` +
      `&offset=${offset.toString()}`;

    // Single-attempt fetch. If /trades starts rate-limiting again (see
    // the historical note on retries above the pagination helper), add the
    // retry back here rather than inlining any ad-hoc retry logic.
    let rows: ReadonlyArray<Record<string, unknown>>;
    try {
      const res = await fetchImpl(url);
      if (!res.ok) {
        log?.warn(
          {
            conditionId,
            offset,
            status: res.status,
            statusText: res.statusText,
            stage: offset === 0 ? "first_page" : "later_page",
          },
          "fetchTrades24h: non-OK response from data-api",
        );
        if (offset === 0) return undefined;
        // Subsequent-page failure — we cannot verify coverage so treat as
        // incomplete rather than silently trusting a partial window.
        return { trades: collected, complete: false };
      }
      const body: unknown = await res.json();
      if (!Array.isArray(body)) {
        log?.warn(
          {
            conditionId,
            offset,
            bodyType: typeof body,
            stage: offset === 0 ? "first_page" : "later_page",
          },
          "fetchTrades24h: response body was not a JSON array",
        );
        if (offset === 0) return undefined;
        return { trades: collected, complete: false };
      }
      rows = body as ReadonlyArray<Record<string, unknown>>;
    } catch (err) {
      log?.warn(
        {
          conditionId,
          offset,
          errorClass: err instanceof Error ? err.constructor.name : typeof err,
          errorMessage: err instanceof Error ? err.message : String(err),
          stage: offset === 0 ? "first_page" : "later_page",
        },
        "fetchTrades24h: fetch threw",
      );
      if (offset === 0) return undefined;
      return { trades: collected, complete: false };
    }

    const json: ReadonlyArray<Record<string, unknown>> = rows;

    let oldestInBatch = Infinity;
    for (const raw of json) {
      const asset = raw["asset"];
      const sideRaw = raw["side"];
      const sizeRaw = raw["size"];
      const priceRaw = raw["price"];
      const tsRaw = raw["timestamp"];

      if (typeof asset !== "string") continue;
      if (sideRaw !== "BUY" && sideRaw !== "SELL") continue;

      const size = typeof sizeRaw === "number" ? sizeRaw : parseFloat(String(sizeRaw));
      const price = typeof priceRaw === "number" ? priceRaw : parseFloat(String(priceRaw));
      const timestampSec =
        typeof tsRaw === "number" ? tsRaw : parseFloat(String(tsRaw));

      if (!isFinite(size) || !isFinite(price) || !isFinite(timestampSec)) continue;

      if (timestampSec < oldestInBatch) oldestInBatch = timestampSec;
      if (timestampSec < cutoffSec) continue;

      collected.push({ asset, side: sideRaw, size, price, timestampSec });
    }

    const batchLen = json.length;
    // Walked past the 24h cutoff — every older page would also be outside,
    // so we have the full window covered.
    if (oldestInBatch < cutoffSec) {
      complete = true;
      break;
    }
    // End of history — the API has no more records. Whatever we collected
    // is the complete trade history of this market.
    if (batchLen < TRADES_PAGE_SIZE) {
      complete = true;
      break;
    }
    // Otherwise loop continues. If we exit the loop normally (offset cap
    // hit) without either condition firing, `complete` stays false.
  }

  return { trades: collected, complete };
}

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
      /** URL slug for the market page on polymarket.com — used by the
       *  dashboard to link titles to https://polymarket.com/event/{slug}. */
      eventSlug: raw.event_slug,
      marketSlug: raw.market_slug,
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
  /** 24-hour trading volume in USDC (two-sided, diagnostic only). */
  volume24h?: number;
  /**
   * 24-hour bid-consuming notional. For normally-evaluated markets this is the
   * exact value derived from the full trade history. For incomplete_volume_data
   * skips it is an estimate: partial trades when pagination was truncated, or
   * volume24h/2 when the fetch failed entirely.
   */
  bidVol24h?: number;
  /**
   * Mirror of `bidVol24h` for the NO BUY leg under two-sided quoting:
   * 24h ask-consuming notional in NO USDC (NO taker-SELL + YES taker-BUY).
   * Same estimate strategy as `bidVol24h` for incomplete_volume_data skips.
   */
  askVol24h?: number;
  depthBidUsdc?: number;
  depthAskUsdc?: number;
  /** USDC queued ahead of our YES BUY at the shielded placement tick. */
  queueAheadUsdc?: number;
  /**
   * Mirror of `queueAheadUsdc` for the NO BUY leg, in NO-side USDC.
   * Computed on the mirrored book using the NO-side shield.
   */
  noQueueAheadUsdc?: number;
  fillRisk?: number;
  marketShareFactor?: number;
  expectedDailyReward?: number;
  expectedFillsPerDay?: number;
  dumpCostPerDay?: number;
  feeCostPerDay?: number;
  compositeScore?: number;
  /** YES-leg depth shield threshold, in YES USDC. */
  shieldUsdc?: number;
  /** NO-leg depth shield threshold, in NO USDC. Mirror of `shieldUsdc`. */
  shieldUsdcNo?: number;
  /**
   * For `shield_unsatisfiable` skips: which leg(s) failed the in-zone depth
   * walk. Lets the dashboard surface the specific cause ("YES BUY can't be
   * shielded" vs "NO BUY can't be shielded" vs "both"). Undefined for
   * non-shield skip reasons.
   */
  shieldFailedSide?: "bid" | "ask" | "both";
  /**
   * For `thin_dump_book` skips: which leg's dump book is too thin to safely
   * exit a fill. Same union as `shieldFailedSide` so the dashboard can use
   * one consistent badge style for per-leg failure surfacing — "bid" = YES
   * leg (after a YES BUY fill we dump YES tokens into YES bids); "ask" =
   * NO leg (after a NO BUY fill we dump NO tokens into mirrored YES asks);
   * "both" = neither leg has a usable next-level bid within
   * stopLossThreshold. Undefined for non-dump-book skip reasons.
   */
  dumpBookFailedSide?: "bid" | "ask" | "both";
  reason:
    | "capital_too_low"
    | "starts_too_soon"
    | "no_event_schedule"
    | "clob_failed"
    | "token_ids"
    | "zone_too_narrow"
    | "shield_unsatisfiable"
    | "midpoint_out_of_range"
    | "thin_dump_book"
    | "incomplete_volume_data"
    | "multi_outcome"
    /**
     * Distinct from `clob_failed` (which covers metadata fetch failures
     * via getMarket) and `shield_unsatisfiable` (which is a real depth
     * verdict). `book_fetch_failed` means we got the metadata + token IDs,
     * tried POST /books for the YES token, and the call threw or returned
     * nothing. Without a book, the shield walk falls back to "false" with
     * zero depth — which historically masqueraded as `shield_unsatisfiable`
     * and made the failure invisible. Surfacing it explicitly lets the
     * dashboard distinguish "we don't know if depth is sufficient" from
     * "we measured depth and it's insufficient."
     */
    | "book_fetch_failed";
  /**
   * For `book_fetch_failed`: the error message captured from the failing
   * getOrderbook call. Mirrors `clobError` for the metadata path. Surfaced
   * as `outcomeDetail` in the dashboard so operators can see whether the
   * cause is HTTP 429, 503, schema parse failure, network timeout, etc.
   */
  bookFetchError?: string;
  /** For capital_too_low: the minimum order size required. */
  minOrderSize?: number;
  /** For capital_too_low: the minimum capitalPerMarket needed to trade this market. */
  capitalNeeded?: number;
  /** rewardsMaxSpread value in price units (post-÷100), attached to every skip for UI context. */
  rewardsMaxSpread?: number;
  /** ISO 8601 event start time from the CLOB market, if available. */
  eventStartTime?: string | null;
  /**
   * Polymarket event slug for the public market page
   * (`https://polymarket.com/event/{eventSlug}`). Persisted on every skip
   * so the dashboard can render a working hyperlink for non-active rows
   * too — previously the dashboard pulled the slug only from
   * `market_configs` (active rows only), so every skipped market lost
   * its link. Populated from the rewards-API `event_slug` (or
   * `market_slug` fallback) on the `clobBaseSkip` path; absent on early
   * preFilter rejections that never resolved CLOB metadata.
   */
  eventSlug?: string | null;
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
  /** Markets that passed pre-CLOB filters but were rejected in evaluate. */
  skipped: SkippedMarket[];
};

// ─── Adapter ─────────────────────────────────────────────────────────

export type HttpRewardsAdapterDeps = {
  apiConfig: { clobUrl: string };
  clobAdapter: HttpClobAdapter;
  /**
   * Gamma adapter used for batched market enrichment. Replaces ~N per-market
   * `clobAdapter.getMarket()` calls per scan with one batched
   * `gammaAdapter.fetchClobLike()` call, eliminating the CLOB 429 rate-limit
   * pressure that surfaced after the v2 rewards endpoint started returning
   * ~400 markets per scan.
   *
   * CLOB getMarket() remains as a fallback only when Gamma omits a market
   * from its response (empirically rare — 0/N misses on production scans).
   * It is NOT used to "verify" fee-bearing markets: Gamma's
   * `feesEnabled: true` flag means a fee schedule is defined (e.g.
   * sports_fees_v2) and does NOT imply a non-zero maker rate — CLOB confirms
   * `maker_base_fee: 0` for every sports_fees_v2 / crypto_fees_v2 market we
   * sampled. Falling back on feesEnabled=true would re-create the original
   * 400-call-per-scan rate-limit storm.
   */
  gammaAdapter: HttpGammaAdapter;
  /** Minimum daily reward pool (USDC) — markets below this are skipped. */
  minRatePerDay: number;
  /**
   * Tag slug whitelist. When non-empty, only markets belonging to one of
   * these categories are fetched. Passed as repeatable `tag_slug` query params.
   * Empty array = no filter (all reward-eligible markets are returned).
   */
  allowedTagSlugs: string[];
  /**
   * Skip markets whose event starts within this many milliseconds from now.
   * Derived from `skipMarketsStartingWithinHours` in RewardScannerConfig.
   * Set to 0 to only skip already-started markets.
   */
  skipMarketsStartingWithinMs: number;
  /**
   * When true, skip the capital_too_low guard so markets are not rejected
   * due to capitalPerMarket being below the minOrderSize threshold.
   * Set to true only for low-capital testing. Default: false.
   */
  bypassMinOrderSizeCheck: boolean;
  /**
   * Fraction of the market's 24h bid-consuming notional used as the BUY-side depth shield.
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
   * Tolerance applied to the strict shield at *gate* sites only — the
   * canSatisfyShield admit check and the share-factor's simulated placement.
   * Mirrors `config.lp.depthShieldTolerancePct`. Must match the order-manager's
   * value or the scanner will admit markets the order-manager refuses to quote
   * (zombie active state). 0 disables the tolerance. Default: 0.
   */
  depthShieldTolerancePct?: number | undefined;
  /**
   * Maximum acceptable slippage for a dump FAK SELL, as a fraction of the fill price.
   * Used at scan time to pre-filter markets where the bid book is too thin to
   * safely dump a position: if the best bid level is the ONLY meaningful level
   * (no second level within stopLossThreshold of bestBid), the market is skipped.
   *
   * Must match the value passed to the fill-handler-engine so that the scan-time
   * check and the runtime dump guard use the same tolerance.
   */
  stopLossThreshold: number;
  /**
   * Fraction of per-market capital allocated to the NO BUY under two-sided
   * quoting. Must match `config.lp.askSideCapitalRatio` so the scanner's
   * share-factor math exactly matches the order-manager's allocation at
   * placement time. 0.5 = symmetric 50/50 split.
   */
  askSideCapitalRatio: number;
  log: LogAdapter;
};

export type HttpRewardsAdapter = {
  /**
   * Fetch reward-eligible markets and return fully-formed LpMarketConfig objects
   * sorted by rewardScore descending.
   *
   * `capitalPerMarket` — USDC allocated per active market slot at the time of
   * this scan. Pass `totalCapital / currentActiveCount` (or an estimate for new
   * candidates). Used for marketShareFactor, position sizing, and cost estimates;
   * passing it at call time avoids stale mutable state in the adapter.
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
   *   8. Apply evaluate filters: event start time, spread viability,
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
   *   - shield_unsatisfiable: zone too narrow or insufficient bid-side depth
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
  fetchMarketConfigs(capitalPerMarket: number, activeMarketIds?: ReadonlySet<string>): Promise<FetchMarketConfigsResult>;

  /**
   * 30-second fast-tick re-evaluator.
   *
   * For each currently-active market, refresh ONLY the order book (and bot
   * open orders) and re-run `evaluate()` against the cached full snapshot.
   * The reward API metadata, CLOB market info, and 24-h trade history are
   * reused from the last `fetchMarketConfigs` call — they don't change on a
   * 30-sec timescale and re-fetching them would cost ~O(activeCount) API
   * hits per tick.
   *
   * Returns the same shape as `fetchMarketConfigs` but restricted to the
   * active set: `configs` are healthy markets (still safe to quote) and
   * `skipped` are markets that must be evicted this tick (book thinned
   * below the shield floor, dump book too thin, spread blown out, etc.).
   *
   * Any active id missing from the cache (e.g. first-run, engine just
   * restarted) is silently ignored — it will be repopulated on the next
   * slow tick. Callers should not treat cache misses as errors.
   *
   * Hard-skip evictions returned here must bypass the score-margin /
   * min-tenure hysteresis in the engine: these are safety signals, not
   * noise-driven rotation.
   */
  refreshActiveSnapshots(
    capitalPerMarket: number,
    activeMarketIds: ReadonlySet<string>,
    getBook?: (marketId: string) => { bids: ReadonlyMap<number, number>; asks: ReadonlyMap<number, number> } | undefined,
  ): Promise<FetchMarketConfigsResult>;

  /**
   * Fetch current reward earnings estimate for a specific market.
   * Uses GET /rewards/markets/{condition_id}.
   */
  fetchMarketEarnings(conditionId: string): Promise<MarketEarnings | undefined>;
};

export function createHttpRewardsAdapter({
  apiConfig,
  clobAdapter,
  gammaAdapter,
  minRatePerDay,
  allowedTagSlugs,
  skipMarketsStartingWithinMs,
  bypassMinOrderSizeCheck,
  depthShieldMultiplier = 0,
  depthShieldMinUsdc = 0,
  depthShieldTolerancePct = 0,
  stopLossThreshold = 0,
  askSideCapitalRatio,
  log,
}: HttpRewardsAdapterDeps): HttpRewardsAdapter {
  const baseUrl = apiConfig.clobUrl;

  // ─── Snapshot cache ───────────────────────────────────────────────
  // Stores the last-evaluated MarketSnapshot per conditionId. Populated
  // at the end of every `fetchMarketConfigs` call (the slow 5-min tick)
  // and consumed by `refreshActiveSnapshots` (the fast 30-sec tick) to
  // avoid re-fetching CLOB market info and 24-h trade history every
  // 30 seconds. Only the `bookData` field is refreshed between slow
  // ticks — everything else is treated as stable on that timescale.
  const snapshotCache = new Map<string, MarketSnapshot>();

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

  // Only the bids/asks arrays are accessed internally — the full Orderbook
  // type (with marketId, tokenId, timestamp) is not required here, and
  // the WS-sourced book path produces bare arrays anyway.
  type BookData = { yesBook?: { bids: OrderbookLevel[]; asks: OrderbookLevel[] } };

  /**
   * Bundle of per-market data used by `evaluate()`. Holds everything the
   * evaluator needs — rewards metadata, CLOB metadata, book snapshot, and
   * 24h trade history — in a single object so callers can assemble snapshots
   * from fresh fetches (5-min tick) or by mutating individual fields of a
   * cached snapshot (30-sec tick).
   */
  type MarketSnapshot = {
    market: RewardMarket;
    clobMarket: ClobMarket | undefined;
    /** Failure message from getMarket when clobMarket is undefined. */
    clobError: string | undefined;
    bookData: BookData | undefined;
    /**
     * Failure message from POST /books when bookData is undefined despite
     * yesTokenId being known. Used by evaluate() to route the market to a
     * `book_fetch_failed` skip with the cause attached as outcomeDetail
     * instead of letting it silently land in `shield_unsatisfiable`.
     * Distinct from `clobError` (metadata fetch failure) — present only
     * when the metadata succeeded but the book call failed.
     */
    bookFetchError: string | undefined;
    /**
     * Result of the 24h trade fetch.
     *   • `undefined`       → first-page fetch failed (data unavailable).
     *   • `{ complete: false, ... }` → pagination truncated by API offset
     *       cap while still inside the 24h window. We do NOT extrapolate —
     *       the market is skipped with reason `incomplete_volume_data`.
     *   • `{ complete: true, trades: [] }` → genuine "no activity" signal
     *       (empty, or short-history market fully walked).
     *   • `{ complete: true, trades: [...] }` → full 24h coverage.
     */
    trades24h: Trades24hResult | undefined;
  };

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
   * Check whether a depth shield on `side` can be satisfied within the
   * rewards zone.
   *
   * When `botOrder` is provided, the bot's own resting BUY order is
   * stripped from the matching side before the depth walk. Our order
   * anchors our position in the FIFO queue but does not itself constitute
   * external shield depth — if we are the only bidder at a price level,
   * there is no one behind us to absorb a fill, so the shield check would
   * be misleading.
   *
   * side="bid" — BUY-YES placements. Walks YES bids at YES prices.
   * side="ask" — BUY-NO placements. Walks the YES book MIRRORED into NO
   *   space (YES asks → NO bids via p → 1−p) at NO prices, exactly the
   *   way the order-manager evaluates the NO leg in
   *   order-manager-engine.ts. Walking YES asks at YES prices instead
   *   would inflate the shield USDC for asymmetric markets (mid ≈ 86¢:
   *   3,100 tokens at YES 87¢ = $2,697 vs NO 13¢ = $403 — same physical
   *   level, very different shield verdict). Using the order-manager's
   *   math here means the scanner agrees with the runtime quoter:
   *   markets it admits are markets the order-manager will actually
   *   place on, no zombie one-sided positions.
   */
  function canSatisfyShield(
    side: BookSide,
    bookData: BookData | undefined,
    rewardsMaxSpread: number,
    tickSize: number,
    shieldUsdc: number,
    botOrder?: { price: number; remainingSize: number },
  ): boolean {
    if (shieldUsdc <= 0) return true;
    const yesBook = bookData?.yesBook;
    if (yesBook === undefined) return false;

    if (side === "bid") {
      // YES BUY shield — walk YES bids at YES prices.
      const rawLevels = yesBook.bids;
      if (rawLevels.length === 0) return false;
      const levels: ReadonlyArray<OrderbookLevel> =
        botOrder !== undefined
          ? stripBotBuyOrder(rawLevels, botOrder.price, botOrder.remainingSize)
          : rawLevels;
      if (levels.length === 0) return false;
      const bestBid = yesBook.bids[0]?.price ?? 0;
      const bestAsk = yesBook.asks[0]?.price ?? bestBid + tickSize;
      const lookup = lookupFromArray(levels, tickSize);
      return canSatisfyShieldPure("bid", bestBid, bestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
    }

    // side === "ask" — NO BUY shield. Mirror the YES book into NO space
    // and walk the NO bids (= mirrored YES asks) at NO prices. botOrder.price
    // is already in NO price space (it's the placed NO BUY's price, e.g.
    // $0.13), so no complementary conversion is needed for the strip.
    const noMirrored = mirrorBook({ bids: yesBook.bids, asks: yesBook.asks }, tickSize);
    const rawLevels = noMirrored.bids;
    if (rawLevels.length === 0) return false;
    const levels: ReadonlyArray<OrderbookLevel> =
      botOrder !== undefined
        ? stripBotBuyOrder(rawLevels, botOrder.price, botOrder.remainingSize)
        : rawLevels;
    if (levels.length === 0) return false;
    // NO best bid = 1 − YES best ask, NO best ask = 1 − YES best bid.
    // Snap defensively — the mirrored book is already snapped, but the
    // rewards-zone boundary calc is sensitive to floating-point drift.
    const yesBestBid = yesBook.bids[0]?.price ?? 0;
    const yesBestAsk = yesBook.asks[0]?.price ?? yesBestBid + tickSize;
    const noBestBid = snapPrice(1 - yesBestAsk, tickSize);
    const noBestAsk = snapPrice(1 - yesBestBid, tickSize);
    const lookup = lookupFromArray(levels, tickSize);
    return canSatisfyShieldPure("bid", noBestBid, noBestAsk, tickSize, rewardsMaxSpread, shieldUsdc, lookup);
  }

  /**
   * Evaluate a single market snapshot against all per-market filters and
   * score it into an `LpMarketConfig`, or return a structured `SkippedMarket`
   * record explaining why it was rejected.
   *
   * This is the single decision function shared by every scan path — the
   * full 5-min refresh and the 30-sec book-only tick both call it. Callers
   * assemble the snapshot from freshly-fetched data (full refresh) or by
   * mutating `bookData` on a cached snapshot (fast tick); the evaluator
   * itself is agnostic about where each field came from.
   *
   * `mode` controls the depth-shield gate threshold:
   *   • "admit"     — strict shield (no tolerance). Used when deciding whether
   *                   to ADD a new market to the active set. We're picky on
   *                   entry: only let in markets with genuine in-zone depth.
   *   • "incumbent" — tolerance-relaxed shield. Used when re-evaluating an
   *                   ALREADY-ACTIVE market against the latest book (fast
   *                   scan). We're forgiving on stay: a small wobble in
   *                   in-zone depth shouldn't kick a market out and reset
   *                   the FIFO clock. Matches the order-manager's placement
   *                   gate so a market we re-affirm here is one we'll quote
   *                   on.
   *
   * The asymmetry is intentional: harder to enter than to stay reduces the
   * "admit then immediately evict" churn (the zombie active-slot bug) while
   * keeping the new-market filter strict.
   */
  function evaluate(
    snapshot: MarketSnapshot,
    capitalPerMarket: number,
    activeMarketIds: ReadonlySet<string> | undefined,
    /**
     * Bot's current open BUY orders keyed by YES token ID.
     * Used to strip our own order from the bid book before the dump-liquidity
     * check — after a fill our order is consumed, so it must not be counted
     * as available dump liquidity.
     */
    activeBuyOrders: ReadonlyMap<string, { price: number; remainingSize: number }>,
    mode: ShieldGateMode,
  ): BuildResult {
    const { market, clobMarket, clobError, bookData, bookFetchError, trades24h } = snapshot;
    // volume24h is guaranteed defined here — Phase 2 filtered markets without it.
    const volume24h = market.volume24h!;
    // Use clobMarket tickSize when available; fall back to 0.01 (most common on Polymarket).
    const tickSizeForDepth = clobMarket?.tickSize ?? 0.01;

    // Extract live bid/ask from the fetched CLOB book snapshot.
    // Used for marketShareFactor estimation. The rewards API `marketSpread`
    // field is intentionally never used because it can lag by minutes.
    const liveBestBid = bookData?.yesBook?.bids?.[0]?.price;
    const liveBestAsk = bookData?.yesBook?.asks?.[0]?.price;

    const { depthBidUsdc, depthAskUsdc } = computeDepthMetrics(
      bookData,
      market.rewardsMaxSpread / 100, // convert % → price units (0–1), same as canSatisfyBidShield
      tickSizeForDepth,
    );

    // ── Bid-consuming flow (base for both shield and fill-risk) ───────
    // Polymarket's `volume_24hr` field is two-sided and over-counts ask-side
    // flow that doesn't threaten our resting BUY. We instead derive the
    // bid-consuming 24h notional directly from public trades:
    //   • YES taker-SELL hits the YES bid directly.
    //   • NO  taker-BUY  matches YES bid at (1 − q) under merged-book rules.
    //
    // We REQUIRE the full 24h trade history to compute this — no extrapolation
    // from a truncated window, no fallback to `volume24h/2`. A market we can't
    // measure is a market we don't trade: any partial sample would under-count
    // flow on high-activity markets (the exact case where the shield matters
    // most) and silently under-size the shield threshold.
    const yesTokenIdForRisk = market.yesTokenId ?? clobMarket?.yesTokenId;
    const noTokenIdForRisk = market.noTokenId ?? clobMarket?.noTokenId;

    // Reject: first-page fetch failed, or pagination truncated inside window.
    // This skip fires BEFORE any shield/fill-risk math so we never make a
    // decision with stale or partial volume data.
    if (trades24h === undefined || !trades24h.complete) {
      // Compute estimated display metrics for the scanner view.
      // These values are DISPLAY-ONLY — the market is still skipped for trading
      // because the full 24h trade history is required to size the shield safely.
      // fillRisk and expectedFillsPerDay remain 0 (they require complete trade data).
      //
      // bidVol24h estimate strategy:
      //   • trades24h defined (truncated pagination): compute the real bid-consuming
      //     notional from the partial trades we already fetched. This is a true
      //     lower bound — same formula as the normal path, just on an incomplete
      //     window. More accurate than any proxy for lightly-truncated fetches.
      //   • trades24h undefined (fetch failed entirely): fall back to volume24h/2
      //     since we have no trade-level data at all.
      let bidVol24hEstimate: number;
      let askVol24hEstimate: number;
      if (trades24h !== undefined && yesTokenIdForRisk !== undefined && noTokenIdForRisk !== undefined) {
        const partialBidTrades = filterBidConsumingTrades(
          trades24h.trades,
          yesTokenIdForRisk,
          noTokenIdForRisk,
        );
        bidVol24hEstimate = sumBidConsumingNotional(partialBidTrades, FILL_RISK_WINDOW_SEC);
        const partialAskTrades = filterAskConsumingTrades(
          trades24h.trades,
          yesTokenIdForRisk,
          noTokenIdForRisk,
        );
        askVol24hEstimate = sumAskConsumingNotional(partialAskTrades, FILL_RISK_WINDOW_SEC);
      } else {
        // Complete fetch failure — no trade data at all; split volume24h evenly
        // across the two legs as a coarse fallback.
        bidVol24hEstimate = volume24h / 2;
        askVol24hEstimate = volume24h / 2;
      }

      // Per-leg shield estimates — same multiplier × per-side flow as the
      // full-data path, so the YES leg's queue/share-factor estimate uses
      // shieldUsdcEstimateYes and the NO leg uses shieldUsdcEstimateNo.
      // shieldUsdcEstimate is the YES-leg value (kept for back-compat with
      // the persisted SkippedMarket.shieldUsdc field).
      const shieldUsdcEstimateYes = computeShieldThreshold(
        bidVol24hEstimate,
        depthShieldMultiplier,
        depthShieldMinUsdc,
      );
      const shieldUsdcEstimateNo = computeShieldThreshold(
        askVol24hEstimate,
        depthShieldMultiplier,
        depthShieldMinUsdc,
      );
      const shieldUsdcEstimate = shieldUsdcEstimateYes;

      // Tolerant counterparts used for hypothetical-placement walks in the
      // queueAhead metric below. Same rationale as the full-data path: the
      // displayed queue position must reflect where the order-manager would
      // actually place if this market were admitted, not the strict shield's
      // hypothetical placement. (The persisted shieldUsdc field above stays
      // strict — that represents "what we'd really want," a separate concept.)
      const shieldGateEstimateYes = applyShieldTolerance(shieldUsdcEstimateYes, depthShieldTolerancePct);
      const shieldGateEstimateNo = applyShieldTolerance(shieldUsdcEstimateNo, depthShieldTolerancePct);

      // Compute queueAheadUsdc using the estimated shield so the scanner shows
      // a realistic queue position rather than the old depthShieldMinUsdc fallback.
      // Mirror the same walk on the NO side with shieldGateEstimateNo so the
      // dashboard can display both legs' queue protection symmetrically.
      let estimatedQueueAheadUsdc: number | undefined;
      let estimatedNoQueueAheadUsdc: number | undefined;
      if (bookData?.yesBook && liveBestBid !== undefined && liveBestAsk !== undefined) {
        // YES leg — same composition as the full-data path so the partial-
        // trade estimate is algebraically consistent with what the full path
        // would emit.
        if (bookData.yesBook.bids.length > 0) {
          estimatedQueueAheadUsdc = computeQueueAheadOnSide(
            bookData.yesBook.bids,
            liveBestBid,
            liveBestAsk,
            tickSizeForDepth,
            market.rewardsMaxSpread / 100,
            shieldGateEstimateYes,
            undefined,
          );
        }

        // NO leg — mirror the YES book and walk NO bids with the tolerant
        // estimate shield (matches order-manager placement; see YES-leg note).
        const noMirroredEst = mirrorBook(
          { bids: bookData.yesBook.bids, asks: bookData.yesBook.asks },
          tickSizeForDepth,
        );
        const noBestBidEst = noMirroredEst.bids[0]?.price;
        const noBestAskEst = noMirroredEst.asks[0]?.price;
        if (noBestBidEst !== undefined && noBestAskEst !== undefined) {
          estimatedNoQueueAheadUsdc = computeQueueAheadOnSide(
            noMirroredEst.bids,
            noBestBidEst,
            noBestAskEst,
            tickSizeForDepth,
            market.rewardsMaxSpread / 100,
            shieldGateEstimateNo,
            undefined,
          );
        }
      }

      // Market-share factor: split capital across YES BUY + NO BUY to
      // match two-sided quoting reality. The scanner's prediction must use
      // the same capital split as the order manager's placement.
      const estYesCapital = capitalPerMarket * (1 - askSideCapitalRatio);
      const estNoCapital = capitalPerMarket * askSideCapitalRatio;
      const estBidsForShare = bookData?.yesBook?.bids;
      const estAsksForShare = bookData?.yesBook?.asks ?? [];
      const estMarketShareFactor =
        estBidsForShare && liveBestBid !== undefined && liveBestAsk !== undefined
          ? computeMarketShareFactor(
              estBidsForShare,
              estAsksForShare,
              liveBestBid,
              liveBestAsk,
              tickSizeForDepth,
              market.rewardsMaxSpread / 100,
              shieldUsdcEstimateYes,
              shieldUsdcEstimateNo,
              estYesCapital,
              estNoCapital,
              false, // no active order — this market is being skipped
            )
          : 1;

      const estExpectedDailyReward = computeExpectedDailyReward(market.ratePerDay, estMarketShareFactor);
      // Skipped pre-Phase-3 (incomplete trade data) — we don't know fillRisk
      // here, so assume 0 fills/day (composite degenerates to gross reward).
      // The market won't actually be ranked since it's being skipped; this
      // value is only persisted for display consistency.
      const estCompositeScore = computeCompositeScore(estExpectedDailyReward, 0);

      const incompleteReason = trades24h === undefined ? "fetch_failed" : "offset_cap_truncated";
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          tradesCollected: trades24h?.trades.length ?? 0,
          reason: incompleteReason,
          bidVol24hEstimate,
          bidVol24hSource: trades24h !== undefined ? "partial_trades" : "volume24h_half",
          estExpectedDailyReward,
        },
        "Skipping market — 24h trade data incomplete (cannot size shield safely); using partial-trade estimate for display",
      );
      return {
        ok: false,
        skip: {
          conditionId: market.conditionId,
          title: market.question,
          rewardScore: market.rewardScore,
          ratePerDay: market.ratePerDay,
          competitiveness: market.competitiveness,
          volume24h,
          reason: "incomplete_volume_data",
          rewardsMaxSpread: market.rewardsMaxSpread / 100,
          // Estimated display metrics (partial trades used as bid/askVol24h source)
          bidVol24h: bidVol24hEstimate,
          askVol24h: askVol24hEstimate,
          depthBidUsdc,
          depthAskUsdc,
          shieldUsdc: shieldUsdcEstimate,
          shieldUsdcNo: shieldUsdcEstimateNo,
          marketShareFactor: estMarketShareFactor,
          expectedDailyReward: estExpectedDailyReward,
          fillRisk: 0,
          expectedFillsPerDay: 0,
          dumpCostPerDay: 0,
          feeCostPerDay: 0,
          compositeScore: estCompositeScore,
          ...(estimatedQueueAheadUsdc !== undefined ? { queueAheadUsdc: estimatedQueueAheadUsdc } : {}),
          ...(estimatedNoQueueAheadUsdc !== undefined ? { noQueueAheadUsdc: estimatedNoQueueAheadUsdc } : {}),
        },
      };
    }

    const bidTrades: ReadonlyArray<BidConsumingTrade> =
      yesTokenIdForRisk !== undefined && noTokenIdForRisk !== undefined
        ? filterBidConsumingTrades(trades24h.trades, yesTokenIdForRisk, noTokenIdForRisk)
        : [];

    const bidVol24h = sumBidConsumingNotional(bidTrades, FILL_RISK_WINDOW_SEC);

    // ── Ask-side mirror (NO BUY leg under two-sided quoting) ───────────
    // Same flow under merged-book matching, just rotated 180°:
    //   • NO  taker-SELL  hits NO bid directly
    //   • YES taker-BUY   hits YES ask ≡ NO bid at (1 − p)
    // Notional is summed in NO USDC so it's apples-to-apples with the NO-
    // side queue-ahead and shield (which are also in NO USDC because the
    // NO BUY leg lives in NO price space).
    const askTrades: ReadonlyArray<AskConsumingTrade> =
      yesTokenIdForRisk !== undefined && noTokenIdForRisk !== undefined
        ? filterAskConsumingTrades(trades24h.trades, yesTokenIdForRisk, noTokenIdForRisk)
        : [];

    const askVol24h = sumAskConsumingNotional(askTrades, FILL_RISK_WINDOW_SEC);

    // ── Shield sized against the flow that actually threatens us ──────
    // shield = max(<sideVol24h> × multiplier, depthShieldMinUsdc).
    //
    // The shield is the minimum in-zone depth we require ahead of us before
    // we'll place an order. Each leg gets its own shield because the same
    // physical level produces very different USDC values in YES vs NO price
    // space (3,100 tokens × $0.87 = $2,697 on YES vs × $0.13 = $403 on NO).
    // Per-side shields keep the gate symmetric on asymmetric markets.
    const shieldUsdcYes = computeShieldThreshold(bidVol24h, depthShieldMultiplier, depthShieldMinUsdc);
    const shieldUsdcNo = computeShieldThreshold(askVol24h, depthShieldMultiplier, depthShieldMinUsdc);
    // Persisted shield value tracks the YES leg (bidVol24h × multiplier) for
    // backwards compatibility with existing dashboard/diagnostics. The NO
    // shield is derived live from `askVol24h` at every quoting tick.
    const shieldUsdc = shieldUsdcYes;
    // Effective gate threshold for shield admit/reject decisions.
    //
    // `selectShieldGate` encodes the asymmetric admit-vs-stay policy:
    //   • admit     → strict shield. Slow-scan entry should be picky.
    //   • incumbent → tolerance-relaxed shield. Fast-scan re-eval should be
    //                 forgiving so a wobbly book doesn't churn the active
    //                 set, and it should match the order-manager's placement
    //                 gate (which also uses the relaxed value) so a market
    //                 we keep here is a market we'll actually quote on.
    //
    // Metrics (queueAheadUsdc, persisted shieldUsdc, dashboard tooltip) stay
    // on the strict value regardless of mode — those represent "what we'd
    // really want here," not the runtime gate.
    const shieldGateYes = selectShieldGate(shieldUsdcYes, depthShieldTolerancePct, mode);
    const shieldGateNo = selectShieldGate(shieldUsdcNo, depthShieldTolerancePct, mode);

    // Share-factor placement walk: ALWAYS uses the tolerant value regardless
    // of mode. The order-manager places at the tolerant price every tick
    // (it doesn't care whether we're in admit vs incumbent flow), so our
    // simulated placement here must match that to give an accurate Q.
    // Using the strict shield in admit mode would compute Q at a worse-
    // priced placement than the order-manager actually produces, biasing
    // share factor downward on tolerance-sensitive markets.
    const sharePlacementShieldYes = applyShieldTolerance(shieldUsdcYes, depthShieldTolerancePct);
    const sharePlacementShieldNo = applyShieldTolerance(shieldUsdcNo, depthShieldTolerancePct);

    // ── Queue ahead of our order (FIFO-correct protection metric) ─────
    // Sum USDC in the live bid book at prices ≥ our actual resting BUY price.
    // Orders above our price have better fill priority; orders at our exact
    // price arrived before ours (FIFO). Orders below our price are filled
    // after us and must NOT be counted.
    //
    // Compute queue-ahead USDC: depth queued strictly ahead of our resting BUY.
    //
    // Two cases:
    //   Active order  — strip our own order from the book first so we don't
    //                   count ourselves, then sum depth at prices ≥ our price.
    //   No order yet  — compute a hypothetical placement using shieldedBidPrice
    //                   (exactly where the order-manager would place) and sum
    //                   depth ahead of that price. Used for scanner candidates
    //                   so the Markets view always shows a meaningful value.
    // Mirror the YES book into NO price space ONCE per evaluate() call.
    // Reused by:
    //   • the NO-leg queue-ahead walk (below)
    //   • the NO-side dump-liquidity check further down
    // Both consume the same mirrored bids/asks, and `mirrorBook` is O(levels)
    // — running it twice per market across a full scan adds up. `noMirrored`
    // is `undefined` when the book is unavailable so callers can fast-path.
    const noMirrored =
      bookData?.yesBook !== undefined
        ? mirrorBook(
            { bids: bookData.yesBook.bids, asks: bookData.yesBook.asks },
            tickSizeForDepth,
          )
        : undefined;

    let queueAheadUsdc = 0;
    let noQueueAheadUsdc = 0;
    if (bookData?.yesBook && liveBestBid !== undefined && liveBestAsk !== undefined) {
      // Pass the TOLERANT (`sharePlacement*`) shields, NOT the strict ones.
      // For active orders, computeQueueAheadOnSide ignores the shield value
      // and walks from the bot's actual price — strict vs tolerant is a
      // no-op here. For NON-active markets (admit candidates, skipped markets,
      // and the dashboard's scanner-candidates view), the function simulates
      // a hypothetical placement via shieldedBidPrice using the shield we
      // pass. The order-manager will quote at the tolerant price if this
      // market is admitted, so the scanner's predicted queueAhead must use
      // the same shield. Using strict here would display a queueAhead
      // computed against a deeper-than-reality placement — not what the
      // operator would actually see once the market goes live.
      const activeYesBuy = activeBuyOrders.get(market.yesTokenId ?? clobMarket?.yesTokenId ?? "");
      queueAheadUsdc = computeQueueAheadOnSide(
        bookData.yesBook.bids,
        liveBestBid,
        liveBestAsk,
        tickSizeForDepth,
        market.rewardsMaxSpread / 100,
        sharePlacementShieldYes,
        activeYesBuy,
      );

      // NO leg — walk the (already-mirrored) NO bids with the NO-side shield.
      // bestBid/bestAsk swap roles in the mirrored frame:
      //   noBestBid = 1 − yesBestAsk
      //   noBestAsk = 1 − yesBestBid
      if (noMirrored !== undefined) {
        const noBestBid = noMirrored.bids[0]?.price;
        const noBestAsk = noMirrored.asks[0]?.price;
        if (noBestBid !== undefined && noBestAsk !== undefined) {
          const activeNoBuy = activeBuyOrders.get(market.noTokenId ?? clobMarket?.noTokenId ?? "");
          noQueueAheadUsdc = computeQueueAheadOnSide(
            noMirrored.bids,
            noBestBid,
            noBestAsk,
            tickSizeForDepth,
            market.rewardsMaxSpread / 100,
            sharePlacementShieldNo,
            activeNoBuy,
          );
        }
      }
    }

    // ── Fill risk (combined queue-eats/hour, both legs) ───────────────
    // Two-sided quoting: either the YES BUY or the NO BUY filling counts as
    // a fill. We compute each leg's queue-eats-per-hour rate (flow ÷ queue,
    // each in its native USDC) and sum them. Each leg's units cancel
    // independently so the sum is unitless and additive — same denominator
    // semantics as the dump-cost calculation downstream.
    // Trade data is guaranteed complete at this point (truncation was
    // rejected above with reason=incomplete_volume_data), so fill-risk
    // always uses the full 24h window as the denominator.
    let fillRiskBid = 0;
    if (bidTrades.length > 0 && queueAheadUsdc > 0) {
      fillRiskBid = computeFillRiskQueueEatsPerHour(bidTrades, FILL_RISK_WINDOW_SEC, queueAheadUsdc);
    }
    let fillRiskAsk = 0;
    if (askTrades.length > 0 && noQueueAheadUsdc > 0) {
      fillRiskAsk = computeFillRiskQueueEatsPerHourAsk(askTrades, FILL_RISK_WINDOW_SEC, noQueueAheadUsdc);
    }
    const fillRisk = fillRiskBid + fillRiskAsk;

    // ── Market-share factor ───────────────────────────────────────────
    // Estimates our fraction of the LP reward pool using the actual
    // S(v,s) = ((v−s)/v)² × size scoring formula from the rewards spec.
    //
    // Delegates to computeMarketShareFactor in the pure depth-shield module,
    // which uses shieldedBidPrice to find the actual placement price (not just
    // best bid). Falls back to 1 when the live book is absent — the
    // shield_unsatisfiable guard catches genuinely unworkable books later.
    const bidsForShare = bookData?.yesBook?.bids;
    const asksForShare = bookData?.yesBook?.asks ?? [];
    // Under two-sided quoting the scanner's Q computation must use the same
    // capital split as the order manager's placement. Pre-compute both sides'
    // capital here and pass them to the share-factor function.
    const yesCapital = capitalPerMarket * (1 - askSideCapitalRatio);
    const noCapital = capitalPerMarket * askSideCapitalRatio;
    // When we already have an open order in this market, our Q is already counted
    // inside bidExistingQ / askExistingQ (it's part of the book). The share
    // function subtracts our own contribution so FRESH and ACTIVE paths are
    // algebraically consistent — see the computeMarketShareFactor doc block.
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
            // Always pass the tolerance-relaxed shields here, regardless of
            // admit vs incumbent mode. The order-manager places at the
            // tolerant price every tick, so the simulated placement walk
            // inside computeMarketShareFactor must match that to give an
            // accurate Q. Using strict shield in admit mode would compute Q
            // at a worse-priced placement than the runtime produces,
            // understating share factor on tolerance-sensitive markets.
            sharePlacementShieldYes,
            sharePlacementShieldNo,
            yesCapital,
            noCapital,
            orderAlreadyInBook,
          )
        : 1; // no book — shield_unsatisfiable will catch unworkable markets

    const expectedDailyReward = computeExpectedDailyReward(market.ratePerDay, marketShareFactor);
    const expectedFillsPerDay = computeExpectedFillsPerDay(fillRisk);
    // Per-leg fills (used by diagnostic dump/fee cost computations below).
    const expectedYesFillsPerDay = computeExpectedFillsPerDay(fillRiskBid);
    const expectedNoFillsPerDay = computeExpectedFillsPerDay(fillRiskAsk);
    // Diagnostic: spread-based dump cost estimate. NO LONGER feeds
    // compositeScore — kept as an informational field surfaced in the
    // dashboard so operators can see "if every fill realised the full
    // round-trip spread cost, this is what we'd lose per day." The actual
    // ranking formula uses fillRisk directly without claiming to know the
    // dollar cost per fill (the unwind engine handles realised exit cost).
    const liveMid =
      liveBestBid !== undefined && liveBestAsk !== undefined
        ? (liveBestBid + liveBestAsk) / 2
        : undefined;
    const marketSpread =
      liveBestBid !== undefined && liveBestAsk !== undefined
        ? Math.max(0, liveBestAsk - liveBestBid)
        : 0;
    const lossPerFillFraction =
      liveMid !== undefined && liveMid > 0 ? marketSpread / liveMid : 0;
    const makerFeeBpsForCost = clobMarket?.makerFeeRate ?? 0;
    const dumpCostPerDay =
      computeDumpCostPerDay(expectedYesFillsPerDay, yesCapital, lossPerFillFraction) +
      computeDumpCostPerDay(expectedNoFillsPerDay, noCapital, lossPerFillFraction);
    const feeCostPerDay =
      computeFeeCostPerDay(expectedYesFillsPerDay, yesCapital, makerFeeBpsForCost) +
      computeFeeCostPerDay(expectedNoFillsPerDay, noCapital, makerFeeBpsForCost);
    // Ranking score: reward / (1 + expected fills). No assumed dollar cost.
    // See computeCompositeScore docstring for the reasoning.
    const compositeScore = computeCompositeScore(
      expectedDailyReward,
      expectedFillsPerDay,
    );

    const baseSkip = {
      conditionId: market.conditionId,
      title: market.question,
      rewardScore: market.rewardScore,
      ratePerDay: market.ratePerDay,
      competitiveness: market.competitiveness,
      volume24h,
      bidVol24h,
      askVol24h,
      depthBidUsdc,
      depthAskUsdc,
      queueAheadUsdc,
      noQueueAheadUsdc,
      fillRisk,
      marketShareFactor,
      expectedDailyReward,
      expectedFillsPerDay,
      dumpCostPerDay,
      feeCostPerDay,
      compositeScore,
      shieldUsdc,
      shieldUsdcNo,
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
      // Unified market deadline: prefer game_start_time (sports kickoff)
      // when present, fall back to end_date_iso (formal resolution date
      // for tournament/season-winner markets). This is what the unwind
      // engine's pre-event FAK trigger reads, so a season-winner market
      // with end_date_iso = 2026-09-30 will correctly time-box exposure
      // against the season-end deadline. See `resolveMarketDeadline`.
      eventStartTime: resolveMarketDeadline(clobMarket.gameStartTime, clobMarket.endDateIso),
      // Prefer event_slug (links to the event page that lists this market)
      // over market_slug (only useful when an event has multiple markets).
      // For LP reward markets they're usually 1:1 anyway.
      eventSlug: market.eventSlug ?? market.marketSlug ?? null,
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

    // Book-fetch failure short-circuit. If we have token IDs but the POST
    // /books call failed during enrichment (slow scan) or the fast-tick
    // refresh fallback failed, downstream depth/queue/shield computations
    // would all collapse to 0 and falsely report `shield_unsatisfiable`.
    // Surface the actual error reason so the dashboard can distinguish
    // "we couldn't fetch the book" from "we measured the book and it's
    // too thin" — operators need that signal to diagnose rate-limit /
    // schema / network issues without grepping logs.
    //
    // Live-WS-fed fast scans (incumbent path with WS book present) never
    // set `bookFetchError`, so this branch is exclusive to genuine HTTP
    // failures.
    if (bookFetchError !== undefined) {
      return {
        ok: false,
        skip: { ...clobBaseSkip, reason: "book_fetch_failed", bookFetchError },
      };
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

    // Guard: skip markets without a scheduled event date. We previously let
    // these through (long-term / futures markets), but in practice the lack of
    // a game_start_time correlates with either malformed metadata or markets
    // whose resolution criteria are unclear — both of which we'd rather not
    // LP into. The explicit skip surfaces these in the dashboard so we can
    // inspect them, rather than silently quoting them.
    // Resolve the unified market deadline: prefer game_start_time (sports
    // kickoff) when present, fall back to end_date_iso (formal resolution
    // date for tournament/season-winner markets). The bot needs SOME
    // deadline to time-box exposure — without one there's no signal for
    // the unwind engine's pre-event FAK trigger and inventory could sit
    // indefinitely.
    const deadline = resolveMarketDeadline(clobMarket.gameStartTime, clobMarket.endDateIso);
    if (!isEventScheduled(deadline)) {
      log.debug(
        { conditionId: market.conditionId },
        "Skipping market — no scheduled event date or resolution deadline",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "no_event_schedule" } };
    }

    // Guard: skip markets whose deadline is too soon (or has already passed).
    if (!isEventNotStartingTooSoon(deadline, skipMarketsStartingWithinMs)) {
      const msUntilDeadline = new Date(deadline).getTime() - Date.now();
      const threshold = skipMarketsStartingWithinMs;
      log.debug(
        {
          conditionId: market.conditionId,
          deadline,
          deadlineSource: clobMarket.gameStartTime !== null ? "gameStartTime" : "endDateIso",
          hoursUntilDeadline: (msUntilDeadline / (1000 * 60 * 60)).toFixed(1),
          thresholdHours: (threshold / (1000 * 60 * 60)).toFixed(0),
        },
        msUntilDeadline <= 0
          ? "Skipping market — deadline has passed"
          : "Skipping market — deadline too soon",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "starts_too_soon" } };
    }

    // Guard: skip markets where the BUY-side depth shield can't be satisfied
    // within the rewards zone. Split into two distinct failure modes so the
    // dashboard can surface them separately:
    //
    //   1. zone_too_narrow — the current bid-ask spread exceeds 2× rewardsMaxSpread,
    //      so no tick at or below bestBid lies within the rewards zone. No shield
    //      size (even 0) would fix this — the book itself is structurally too wide.
    //
    //   2. shield_unsatisfiable — the zone has room, but the in-zone bid depth
    //      behind us doesn't reach the shield threshold. A smaller shield, or
    //      more external depth, could make this market qualify later.
    //
    // Strip the bot's own resting BUY order before the depth walk so that our
    // own order is never counted as external shield depth (it disappears the
    // moment it is filled). Same strip is applied to the dump-liquidity check
    // below. Fixes the Houkes/Kolar incident where the scanner saw ~$3,500 at
    // 48¢ — nearly all of which was the bot's own order.
    const bestBidForZone = bookData?.yesBook?.bids?.[0]?.price;
    const bestAskForZone = bookData?.yesBook?.asks?.[0]?.price;
    if (bestBidForZone !== undefined && bestAskForZone !== undefined) {
      const slack = rewardsBoundaryTicks(
        bestBidForZone,
        bestAskForZone,
        clobMarket.tickSize,
        market.rewardsMaxSpread / 100,
      );
      if (slack === 0 && bestAskForZone - bestBidForZone > market.rewardsMaxSpread / 100) {
        log.debug(
          {
            conditionId: market.conditionId,
            title: market.question,
            bestBid: bestBidForZone,
            bestAsk: bestAskForZone,
            spread: +(bestAskForZone - bestBidForZone).toFixed(4),
            rewardsMaxSpread: (market.rewardsMaxSpread / 100).toFixed(4),
          },
          "Skipping market — rewards zone too narrow (bid-ask spread exceeds 2× maxSpread)",
        );
        return { ok: false, skip: { ...clobBaseSkip, reason: "zone_too_narrow" } };
      }
    }

    // Two-sided shield check: both the BID side (for our YES BUY) and the
    // ASK side (for our NO BUY) must satisfy the shield within the rewards
    // zone. Under two-sided quoting we place both orders on every active
    // market, so a market that fails either side is unsafe end-to-end.
    const botYesBuy = activeBuyOrders.get(yesTokenId);
    const botNoBuy = activeBuyOrders.get(noTokenId);
    // Asymmetric admit-vs-stay shield gate (see `mode` doc on evaluate):
    //   • admit (slow scan): shieldGate{Yes,No} === strict shield. Picky
    //     entry — only admit markets with genuine in-zone depth.
    //   • incumbent (fast scan): shieldGate{Yes,No} === tolerance-relaxed
    //     shield. Forgiving stay — a small wobble in in-zone depth shouldn't
    //     evict an active market, and the relaxed value matches the
    //     order-manager's placement gate so a market we keep here is one
    //     we'll actually quote on (avoids the zombie active-slot bug).
    const bidOk = canSatisfyShield("bid", bookData, market.rewardsMaxSpread / 100, clobMarket.tickSize, shieldGateYes, botYesBuy);
    const askOk = canSatisfyShield("ask", bookData, market.rewardsMaxSpread / 100, clobMarket.tickSize, shieldGateNo, botNoBuy);
    if (!bidOk || !askOk) {
      // Surface which leg(s) failed so the dashboard can display "YES BUY
      // unshieldable" vs "NO BUY unshieldable" vs "both" without each
      // operator needing to triangulate from book state.
      const shieldFailedSide: "bid" | "ask" | "both" =
        !bidOk && !askOk ? "both" : !bidOk ? "bid" : "ask";
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          bidOk,
          askOk,
          shieldFailedSide,
          shieldUsdcYes: Math.round(shieldUsdcYes),
          shieldUsdcNo: Math.round(shieldUsdcNo),
          bidVol24h: Math.round(bidVol24h),
          askVol24h: Math.round(askVol24h),
          volume24h: Math.round(volume24h),
          tickSize: clobMarket.tickSize,
          rewardsMaxSpread: (market.rewardsMaxSpread / 100).toFixed(4),
        },
        "Skipping market — shield unsatisfiable on at least one side",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "shield_unsatisfiable", shieldFailedSide } };
    }

    // Guard: skip markets where EITHER side's book is too thin to safely
    // dump a fill after it happens.
    //
    // When a BUY LP order is filled, the bot immediately places a FAK SELL
    // into the OPPOSITE side of the merged book to exit. Under two-sided
    // quoting we have two potential inventory paths:
    //   • YES BUY fill → SELL YES → consumes the YES bid side.
    //   • NO  BUY fill → SELL NO  → consumes the NO  bid side (= YES ask
    //                                  side via the complement).
    //
    // Either unwind route needs a usable next-level bid within
    // `stopLossThreshold` of the top. A market thin on only one side is
    // still unsafe because we can't control which of our two orders fills
    // first. Run the same `hasSufficientDumpLiquidity` check on both sides
    // and skip if either fails.
    //
    // Implementation: reuse the bid-oriented pure helper on the mirrored
    // book for the NO-side check. No duplicated code — the same walker
    // treats mirrored-YES-asks as NO-bids transparently.
    if (stopLossThreshold !== undefined && bookData?.yesBook) {
      // Helper: run the dump-liquidity PRICE check on one bid-oriented
      // level array. Returns true on success, false + logs on failure.
      //
      // Size guard removed (was: minRequiredSize ≈ position notional).
      // The unwind engine handles size-shortfall via iterative ticking:
      // each Phase-2 FAK fills what the matching engine can clear above
      // the safety floor, and remaining inventory carries to the next
      // 5 s tick. The size guard rejected ~85% of candidates that the
      // engine would have exited cleanly given a few ticks; only the
      // price guard survives here, catching markets with a true gap
      // below bestBid (no bid within stopLossThreshold) where the
      // engine would be permanently held-by-floor and forced to
      // crystallise the maximum loss at pre-event FAK.
      const dumpCheckOneSide = (
        sideLabel: "yes" | "no",
        rawBids: ReadonlyArray<OrderbookLevel>,
        botOrder: { price: number; remainingSize: number } | undefined,
      ): boolean => {
        const bidsForCheck = botOrder
          ? stripBotBuyOrder(rawBids, botOrder.price, botOrder.remainingSize)
          : rawBids;
        if (hasSufficientDumpLiquidity(bidsForCheck, stopLossThreshold)) {
          return true;
        }
        const bestBid = bidsForCheck[0]?.price;
        const nextDistinctBid = bidsForCheck.find((b) => b.price < (bestBid ?? 0))?.price;
        const rawMinDumpPrice = bestBid !== undefined ? bestBid * (1 - stopLossThreshold) : undefined;
        log.debug(
          {
            conditionId: market.conditionId,
            title: market.question,
            side: sideLabel,
            bestBid: bestBid?.toFixed(4),
            nextDistinctBid: nextDistinctBid?.toFixed(4),
            minDumpPrice: rawMinDumpPrice?.toFixed(4),
            stopLossThreshold,
            botOrderStripped: botOrder !== undefined,
            botOrderPrice: botOrder?.price.toFixed(4),
          },
          `Skipping market — ${sideLabel.toUpperCase()}-side has a price gap below bestBid (no bid within stopLossThreshold)`,
        );
        return false;
      };

      // Run BOTH side checks (no short-circuit) so we know whether the
      // failure is one-sided or both-sided. Mirrors the two-sided shield
      // check above which surfaces `shieldFailedSide` to the dashboard.
      //
      // YES-side dump check: bot's YES BUY is stripped from YES bids.
      const yesDumpOk = dumpCheckOneSide(
        "yes",
        bookData.yesBook.bids,
        activeBuyOrders.get(yesTokenId),
      );

      // NO-side dump check: bot's NO BUY is stripped from NO bids (=
      // mirrored YES asks). Reuses the `noMirrored` array hoisted above
      // — same merged-book mirror, same tick size — so the scan does at
      // most one mirrorBook() call per market.
      const noDumpOk = noMirrored === undefined
        ? true
        : dumpCheckOneSide(
            "no",
            noMirrored.bids,
            activeBuyOrders.get(noTokenId),
          );

      if (!yesDumpOk || !noDumpOk) {
        // Match the shieldFailedSide naming so the dashboard can route
        // both per-leg-failure types through one badge style.
        const dumpBookFailedSide: "bid" | "ask" | "both" =
          !yesDumpOk && !noDumpOk ? "both" : !yesDumpOk ? "bid" : "ask";
        return {
          ok: false,
          skip: { ...clobBaseSkip, reason: "thin_dump_book", dumpBookFailedSide },
        };
      }
    }

    // Maker fee guard removed: LP reward markets on Polymarket are universally
    // 0 bps maker (sports_fees_v2 / crypto_fees_v2 / no-fee markets all report
    // maker_base_fee=0 in CLOB). The makerFeeRate field is still threaded
    // through LpMarketConfig + events as an audit hook for the (so-far
    // hypothetical) case of a non-zero maker fee on the rewards feed.

    const maxPosition = Math.ceil((capitalPerMarket / mid) * 3);

    const base = {
      title: market.question,
      marketId: market.conditionId,
      yesTokenId,
      noTokenId,
      tickSize: clobMarket.tickSize,
      minOrderSize: market.rewardsMinSize!,
      clobMinOrderSize: clobMarket.minOrderSize,
      // API returns rewardsMaxSpread as a percentage (e.g. 4.5 = 4.5%).
      // calcLpSpread expects it in price units (0–1), so divide by 100.
      rewardsMaxSpread: market.rewardsMaxSpread / 100,
      ratePerDay: market.ratePerDay,
      competitiveness: market.competitiveness,
      rewardScore: market.rewardScore,
      maxPosition,
      // Unified market deadline: prefer game_start_time (sports kickoff)
      // when present, fall back to end_date_iso (formal resolution date
      // for tournament/season-winner markets). This is what the unwind
      // engine's pre-event FAK trigger reads, so a season-winner market
      // with end_date_iso = 2026-09-30 will correctly time-box exposure
      // against the season-end deadline. See `resolveMarketDeadline`.
      eventStartTime: resolveMarketDeadline(clobMarket.gameStartTime, clobMarket.endDateIso),
      // Prefer event_slug (links to the event page that lists this market)
      // over market_slug (only useful when an event has multiple markets).
      // For LP reward markets they're usually 1:1 anyway.
      eventSlug: market.eventSlug ?? market.marketSlug ?? null,
      // Outcome names for cockpit display: 'Yes'/'No' for binary markets,
      // player/team names for negRisk match markets. Resolved at gamma
      // enrichment time (see deriveOutcomeNames). Null when the gamma
      // adapter didn't supply them (e.g. CLOB-fallback path) — the UI
      // degrades to YES/NO labels. Read via a Gamma-shaped narrow-cast
      // because `clobMarket` is typed as `ClobMarket` (which lacks the
      // fields) but is structurally `GammaClobLikeMarket` at runtime
      // when it came from gamma — see enrichOne() for the cast site.
      outcomeYes:
        (clobMarket as unknown as Partial<GammaClobLikeMarket>).outcomeYes ?? null,
      outcomeNo:
        (clobMarket as unknown as Partial<GammaClobLikeMarket>).outcomeNo ?? null,
      // Maker fee rate in bps — must match the signed order or exchange rejects it.
      // LP reward markets are almost always 0; carry the real value from the CLOB.
      makerFeeRate: clobMarket.makerFeeRate,
      volume24h,
      bidVol24h,
      askVol24h,
      depthBidUsdc,
      depthAskUsdc,
      queueAheadUsdc,
      noQueueAheadUsdc,
      fillRisk,
      marketShareFactor,
      expectedDailyReward,
      expectedFillsPerDay,
      dumpCostPerDay,
      feeCostPerDay,
      compositeScore,
      shieldUsdc,
      shieldUsdcNo,
      allocatedCapital: capitalPerMarket,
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

  /**
   * Hoisted hard-filter gate. Applied on the slow tick BEFORE fetchTrades24h
   * so that markets certain to be rejected downstream don't consume /trades
   * API budget (200 req / 10s Cloudflare cap). Every filter here is also
   * re-applied inside `evaluate()` — this is purely an optimisation to avoid
   * wasting one /trades request per doomed market. The skip reasons emitted
   * here mirror the reasons emitted by evaluate() so the dashboard outcome
   * columns don't fork.
   *
   * Only covers filters derivable from CLOB market + orderbook (no trade
   * history). Trade-dependent filters (shield_unsatisfiable, thin_dump_book,
   * incomplete_volume_data) stay in evaluate().
   */
  function preFilter(
    market: RewardMarket,
    clobMarket: ClobMarket | undefined,
    clobError: string | undefined,
    bookData: BookData | undefined,
    capitalPerMarket: number,
  ): { proceed: true } | { proceed: false; skip: SkippedMarket } {
    // volume24h is guaranteed defined here — Phase 2 filtered markets without it.
    const baseSkip = {
      conditionId: market.conditionId,
      title: market.question,
      rewardScore: market.rewardScore,
      ratePerDay: market.ratePerDay,
      competitiveness: market.competitiveness,
      volume24h: market.volume24h!,
      rewardsMaxSpread: market.rewardsMaxSpread / 100,
    } as const;

    if (clobMarket === undefined) {
      log.warn(
        { conditionId: market.conditionId, clobError },
        "Skipping market — CLOB fetch failed or market not found",
      );
      return {
        proceed: false,
        skip: { ...baseSkip, reason: "clob_failed", ...(clobError !== undefined && { clobError }) },
      };
    }

    // rewardsMinSize is guaranteed defined here — Phase 2 filtered markets without it.
    const rewardsMinSize = market.rewardsMinSize!;

    const clobBase = {
      ...baseSkip,
      // Unified market deadline: prefer game_start_time (sports kickoff)
      // when present, fall back to end_date_iso (formal resolution date
      // for tournament/season-winner markets). This is what the unwind
      // engine's pre-event FAK trigger reads, so a season-winner market
      // with end_date_iso = 2026-09-30 will correctly time-box exposure
      // against the season-end deadline. See `resolveMarketDeadline`.
      eventStartTime: resolveMarketDeadline(clobMarket.gameStartTime, clobMarket.endDateIso),
      // Prefer event_slug (links to the event page that lists this market)
      // over market_slug (only useful when an event has multiple markets).
      // For LP reward markets they're usually 1:1 anyway.
      eventSlug: market.eventSlug ?? market.marketSlug ?? null,
      minOrderSize: rewardsMinSize,
    } as const;

    // Skip markets with more than 2 outcomes. Every conditionId on
    // Polymarket is binary (YES/NO) today — even within a negRisk
    // multi-outcome event each sibling conditionId is its own binary
    // market with its own YES/NO token pair. This filter is purely
    // defensive: if Polymarket ever surfaces a 3+ outcome conditionId,
    // our two-sided LP strategy (which relies on the YES + NO = 1
    // complement invariant) would break, so we reject it explicitly
    // rather than producing nonsense share factors. We don't intend
    // to support such markets.
    //
    // negRisk binary markets are NOT rejected here — they're treated
    // identically to plain binary at every layer of the bot (merged
    // book mirroring, share factor, fill handler routing) and only
    // differ at the signing layer (negRiskCtfExchange contract instead
    // of ctfExchange), which the chain adapter routes by `cfg.negRisk`.
    if (clobMarket.outcomeCount > 2) {
      return { proceed: false, skip: { ...clobBase, reason: "multi_outcome" } };
    }

    const yesTokenId = market.yesTokenId ?? clobMarket.yesTokenId;
    const noTokenId = market.noTokenId ?? clobMarket.noTokenId;
    if (!yesTokenId || !noTokenId) {
      return { proceed: false, skip: { ...clobBase, reason: "token_ids" } };
    }

    const mid = market.midpointPrice;
    if (mid === undefined || mid <= 0) {
      const midpointClobError = mid === undefined
        ? "midpoint price missing from rewards API"
        : `midpoint price invalid (${mid.toString()})`;
      return { proceed: false, skip: { ...clobBase, reason: "clob_failed", clobError: midpointClobError } };
    }

    if (!isMidpointSafeToQuote(mid)) {
      return { proceed: false, skip: { ...clobBase, reason: "midpoint_out_of_range" } };
    }

    const capitalCheck = checkCapitalSufficiency(capitalPerMarket, rewardsMinSize, bypassMinOrderSizeCheck);
    if (!capitalCheck.ok) {
      return {
        proceed: false,
        skip: {
          ...clobBase,
          reason: "capital_too_low",
          minOrderSize: rewardsMinSize,
          capitalNeeded: capitalCheck.capitalNeeded,
        },
      };
    }

    // Skip markets without a deadline. Mirrors evaluate() — see the
    // detailed rationale there. Hoisting this into preFilter avoids a
    // wasted /trades fetch for markets that evaluate() would reject anyway.
    // Use the unified deadline so tournament/season markets (no
    // game_start_time but a formal end_date_iso) flow through.
    const deadline = resolveMarketDeadline(clobMarket.gameStartTime, clobMarket.endDateIso);
    if (!isEventScheduled(deadline)) {
      return { proceed: false, skip: { ...clobBase, reason: "no_event_schedule" } };
    }
    if (!isEventNotStartingTooSoon(deadline, skipMarketsStartingWithinMs)) {
      return { proceed: false, skip: { ...clobBase, reason: "starts_too_soon" } };
    }

    // zone_too_narrow — needs the live book. Mirrors the check in evaluate().
    const bestBidForZone = bookData?.yesBook?.bids?.[0]?.price;
    const bestAskForZone = bookData?.yesBook?.asks?.[0]?.price;
    if (bestBidForZone !== undefined && bestAskForZone !== undefined) {
      const slack = rewardsBoundaryTicks(
        bestBidForZone,
        bestAskForZone,
        clobMarket.tickSize,
        market.rewardsMaxSpread / 100,
      );
      if (slack === 0 && bestAskForZone - bestBidForZone > market.rewardsMaxSpread / 100) {
        return { proceed: false, skip: { ...clobBase, reason: "zone_too_narrow" } };
      }
    }

    return { proceed: true };
  }

  // ─── Public Methods ───────────────────────────────────────────────

  async function fetchMarketConfigs(capitalPerMarket: number, activeMarketIds?: ReadonlySet<string>): Promise<FetchMarketConfigsResult> {
    log.info({}, "Fetching market configs...");

    // ── Phase 1: collect all pre-CLOB candidates ─────────────────────
    // Each tag slug is queried independently so results stay rate-sorted DESC,
    // which is required for the early-exit optimisation to work correctly.
    // Combining multiple tag_slug params in a single request breaks the sort
    // order (the API returns them tag-by-tag, not globally sorted), causing
    // the early-exit to fire on page 1 and miss all high-rate markets.
    //
    // When allowedTagSlugs is empty we make one unfiltered call, which
    // returns all reward-eligible markets regardless of category.

    const tagsToQuery: Array<string | undefined> =
      allowedTagSlugs.length > 0 ? allowedTagSlugs : [undefined];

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
          // in evaluate using reliable CLOB data instead.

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
    //   • hasRewardsMinSize — market is configured for LP rewards
    //   • hasVolumeData — needed for fill-risk and shield arithmetic
    //   • rewardEndDate in the past — reward period already over
    //
    // Filters deferred to Phase 3 (require CLOB data):
    //   • midpoint in [0.10, 0.90] — prices often missing from rewards API
    //   • skipMarketsStartingWithinMs — game_start_time only in CLOB
    //   • shield_unsatisfiable — needs the live order book
    //   • capital vs minOrderSize — rewardsMinSize cross-checked against CLOB

    const now = Date.now();

    const cheapFiltered = allCandidates.filter((m) => {
      // Markets without a min size are not properly configured for LP rewards.
      if (!hasRewardsMinSize(m.rewardsMinSize)) return false;
      // Markets without volume data can't have fill risk computed — unknown
      // volume could hide dangerous activity, so don't treat it as zero.
      if (!hasVolumeData(m.volume24h)) return false;
      if (!isRewardPeriodActive(m.rewardEndDate, now)) return false;
      return true;
    });

    log.debug(
      { before: allCandidates.length, after: cheapFiltered.length },
      "Phase 2 cheap filters applied",
    );

    // Sort by rewardScore DESC for CLOB-enrichment ordering. The final ranking
    // for selection is by compositeScore (expectedDailyReward / risk denom),
    // computed in evaluate once book/fill-risk data is available.
    cheapFiltered.sort((a, b) => b.rewardScore - a.rewardScore);

    log.info(
      { total: cheapFiltered.length },
      "All pages fetched — CLOB-enriching all candidates",
    );

    // ── Fetch bot's open BUY orders (once per scan) ──────────────────────
    // Used in Phase 3 to strip our own order from the bid book before the
    // dump-liquidity check. Our resting BUY is consumed by a fill and must
    // not be counted as available dump liquidity.
    // Keyed by YES token ID so the lookup in evaluate is O(1).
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
      // Non-fatal: fall back to uncorrected book. The runtime Phase-2
      // safety floor remains the last line of defence.
      log.warn({ error: err }, "scanner: failed to fetch open orders — dump check will use raw book");
    }

    // ── Phase 3: enrich in batches, apply post-fetch filters ────────────
    // All cheapFiltered candidates are enriched so compositeScore (which
    // accounts for fill risk via live order book depth) can rank the full
    // pool. We deliberately do NOT stop early — a market with lower rewardScore
    // but zero volume and deep book can easily outrank a high-rewardScore market
    // with heavy volume.
    //
    // Enrichment source: ONE batched Gamma /markets/keyset fetch covers all
    // candidates' tokens / gameStartTime / negRisk / tickSize / minOrderSize
    // in a single call (with internal pagination). This replaces the previous
    // per-market CLOB getMarket() loop, which fanned out to ~400 calls per
    // scan post-v2-cutover and consistently tripped CLOB's 429 rate limit.
    //
    // CLOB getMarket() is retained as a per-market fallback only when:
    //   • Gamma omits a candidate from its response (empirically rare), or
    //   • Gamma reports `feesEnabled: true`, in which case we re-fetch via
    //     CLOB to read the precise `maker_base_fee` rate (Gamma doesn't
    //     expose it). Sports LP reward markets are virtually all 0-fee, so
    //     this path fires almost never in production.
    const CLOB_BATCH_SIZE = 5;
    const configs: LpMarketConfig[] = [];
    const skipped: SkippedMarket[] = [];
    // Tracks every conditionId evaluated this slow tick so the cache can
    // drop entries for markets that fell off the rewards API.
    const enrichedIdsForCache = new Set<string>();

    // ── Batched Gamma enrichment (replaces N per-market CLOB calls) ──────
    let gammaEnrichments = new Map<string, GammaClobLikeMarket>();
    try {
      gammaEnrichments = await gammaAdapter.fetchClobLike(
        cheapFiltered.map((m) => m.conditionId),
      );
      log.debug(
        { requested: cheapFiltered.length, returned: gammaEnrichments.size },
        "Phase 3 batched Gamma enrichment complete",
      );
    } catch (err) {
      // Non-fatal: every market falls through to CLOB getMarket(). This
      // restores pre-Gamma behaviour, including the 429 rate-limit risk —
      // emit a warn so the operator knows the optimisation is bypassed.
      log.warn(
        { error: err },
        "Phase 3 Gamma enrichment failed — falling back to per-market CLOB",
      );
    }

    /**
     * Resolve a candidate to a ClobMarket-shaped enrichment, preferring the
     * batched Gamma result and falling back to a per-market CLOB call only
     * when Gamma omits the market entirely.
     *
     * On `feesEnabled` semantics: Gamma's `feesEnabled: true` flag means the
     * market has a fee schedule defined (e.g. `sports_fees_v2`,
     * `crypto_fees_v2`), NOT that the maker side is non-zero. Verified by
     * cross-referencing CLOB's `/markets/{cid}` for the same condition_ids:
     * `sports_fees_v2` markets consistently report `maker_base_fee: 0`. LP
     * reward markets are universally 0 bps maker, so we trust Gamma's default
     * makerFeeRate=0 instead of falling back to CLOB on every sports market —
     * doing the latter recreates the exact 400-call-per-scan rate-limit storm
     * this change exists to fix.
     *
     * Returns the same discriminated-union shape as `clobAdapter.getMarket`
     * so the downstream evaluator stays single-source.
     */
    async function enrichOne(
      conditionId: string,
    ): Promise<{ ok: true; market: ClobMarket } | { ok: false; error: string }> {
      const fromGamma = gammaEnrichments.get(conditionId);
      if (fromGamma !== undefined) {
        // Cast to ClobMarket — the structural shape is identical (see the
        // clobMarketSchema transform output in adapters/http-clob.ts).
        return { ok: true, market: fromGamma as unknown as ClobMarket };
      }
      // Fallback: Gamma omitted this market — re-fetch via CLOB so we still
      // surface a structured `clob_failed` skip if both APIs disagree.
      return clobAdapter.getMarket(conditionId);
    }

    // ── Batched book fetch (replaces per-market POST /books) ──────────
    // POST /books accepts an array of token_ids and returns one entry per
    // token in a single response. Calling it once per market — the previous
    // shape — burnt N requests for N candidates and consistently tripped
    // the published 50/10s rate limit on /books in "all" mode. Batching
    // collapses that to ~ceil(N/50) calls per scan (≤4 for ~200 markets),
    // well under the cap and an order of magnitude faster end-to-end.
    //
    // Token-ID resolution prefers `market.yesTokenId` (from the rewards API
    // response, which usually carries it) and falls back to Gamma's batched
    // enrichment. Markets where neither source has a token ID will land on
    // the per-market `clobAdapter.getMarket` fallback inside the loop below
    // and may still produce a single-market book fetch if their fallback
    // metadata succeeds. That's the rare path; in production the rewards
    // API populates tokens for >99% of LP-reward markets.
    const tokenIdsForBatch: string[] = [];
    const tokenIdByConditionId = new Map<string, string>();
    for (const m of cheapFiltered) {
      const tokenId =
        m.yesTokenId
        ?? gammaEnrichments.get(m.conditionId)?.yesTokenId;
      if (tokenId !== undefined) {
        tokenIdsForBatch.push(tokenId);
        tokenIdByConditionId.set(m.conditionId, tokenId);
      }
    }

    let preFetchedBooks = new Map<string, BookData>();
    let preFetchedBooksError: string | undefined;
    if (tokenIdsForBatch.length > 0) {
      try {
        const orderbooks = await clobAdapter.getOrderbooks(tokenIdsForBatch);
        for (const [tokenId, book] of orderbooks) {
          preFetchedBooks.set(tokenId, { yesBook: book });
        }
        log.debug(
          {
            requested: tokenIdsForBatch.length,
            returned: orderbooks.size,
            chunks: Math.ceil(tokenIdsForBatch.length / 50),
          },
          "Phase 3 batched book fetch complete",
        );
      } catch (err: unknown) {
        // Single-call failure cascades to every market in the batch — they
        // all land in `book_fetch_failed` with this error attached. The
        // single error is captured here and threaded into each market's
        // snapshot via `bookFetchError` so the dashboard surfaces the
        // shared cause (e.g. "POST /books failed (429): rate limit ...")
        // instead of dozens of individually-failed-looking rows.
        preFetchedBooksError = err instanceof Error ? err.message : String(err);
        log.warn(
          { error: preFetchedBooksError, requested: tokenIdsForBatch.length },
          "scanner: batched getOrderbooks failed — every candidate will be skipped as book_fetch_failed",
        );
      }
    }

    for (let i = 0; i < cheapFiltered.length; i += CLOB_BATCH_SIZE) {
      const batch = cheapFiltered.slice(i, i + CLOB_BATCH_SIZE);

      const enriched = await Promise.all(
        batch.map(async (market) => {
          // ── Stage 1: market metadata (Gamma batched, CLOB fallback).
          const clobResult = await enrichOne(market.conditionId);
          const clobMarket = clobResult.ok ? clobResult.market : undefined;
          const clobError = !clobResult.ok ? clobResult.error : undefined;

          // ── Stage 2: order book — read from the pre-fetched batch map.
          //
          // Resolution path:
          //   1. Prefer the token ID we resolved during pre-fetch (from
          //      market.yesTokenId or Gamma's batched enrichment).
          //   2. Fall back to clobMarket.yesTokenId if Stage 1's per-market
          //      CLOB getMarket() filled it in late (only fires when neither
          //      rewards API nor Gamma had a token ID up front).
          //
          // Failure attribution mirrors the previous shape:
          //   • Pre-fetch succeeded and our token's book is in the map → use it.
          //   • Pre-fetch succeeded but our token is missing → server omitted
          //     the entry (rare; legacy or invalid token).
          //   • Pre-fetch failed wholesale → every market in this scan
          //     inherits the same `bookFetchError` and lands in
          //     `book_fetch_failed`. The dashboard then shows the shared
          //     cause (e.g. 429 body) on every row, which is the right
          //     signal — one failure dragged the whole scan down.
          //   • Late-resolved tokenId (Gamma didn't have it but CLOB
          //     getMarket did) → fall through to a single-market HTTP fetch
          //     here, since the pre-fetch couldn't have included it. This
          //     path is rare in production and stays bounded.
          let bookData: BookData | undefined;
          let bookFetchError: string | undefined;
          const yesTokenId = market.yesTokenId ?? clobMarket?.yesTokenId;
          if (yesTokenId !== undefined) {
            const preFetched = preFetchedBooks.get(yesTokenId);
            if (preFetched !== undefined) {
              bookData = preFetched;
            } else if (preFetchedBooksError !== undefined) {
              // Whole-batch failure — surface the shared cause.
              bookFetchError = preFetchedBooksError;
            } else if (tokenIdByConditionId.has(market.conditionId)) {
              // The pre-fetch ran with this tokenId but the server omitted
              // it from the response. Treat as a per-market book failure.
              bookFetchError = `POST /books returned no entry for token ${yesTokenId}`;
              log.warn(
                {
                  conditionId: market.conditionId,
                  title: market.question,
                  yesTokenId,
                },
                "scanner: token missing from batched /books response",
              );
            } else {
              // Late-resolved token (Gamma + rewards API both lacked it,
              // CLOB getMarket() filled it in). Fall back to a single-market
              // fetch — this path is rare and bounded.
              try {
                const yesBook = await clobAdapter.getOrderbook(yesTokenId);
                bookData = { yesBook };
              } catch (err: unknown) {
                bookFetchError = err instanceof Error ? err.message : String(err);
                log.warn(
                  {
                    conditionId: market.conditionId,
                    title: market.question,
                    yesTokenId,
                    error: bookFetchError,
                  },
                  "scanner: late-resolved getOrderbook fallback failed",
                );
              }
            }

            if (bookData?.yesBook !== undefined) {
              const yesBook = bookData.yesBook;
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

          // ── Stage 3: hoisted hard filters (CLOB + book only).
          // If a market fails any of these it would be rejected by evaluate()
          // anyway — skip without burning a /trades request. This is the single
          // biggest lever for keeping us under the 200 req / 10s Cloudflare cap
          // when cheapFiltered is large (~200 markets per slow tick).
          const gate = preFilter(market, clobMarket, clobError, bookData, capitalPerMarket);
          if (!gate.proceed) {
            return {
              market,
              clobMarket,
              clobError,
              bookData,
              bookFetchError,
              trades24h: undefined,
              preSkip: gate.skip,
            };
          }

          // ── Stage 4: trade history (only for survivors).
          // Trade fetch internally paginates up to the 10k API cap with 6-attempt
          // exponential backoff on 429/5xx/network errors.
          const trades24h = await fetchTrades24h(market.conditionId, { log });
          return {
            market,
            clobMarket,
            clobError,
            bookData,
            bookFetchError,
            trades24h,
            preSkip: undefined as SkippedMarket | undefined,
          };
        }),
      );

      for (const item of enriched) {
        const { preSkip, ...snapshot } = item;
        if (preSkip !== undefined) {
          skipped.push(preSkip);
        } else {
          // Slow scan handles BOTH new admits and re-evaluating markets that
          // are already in the active set (via activeMarketIds). The shield
          // gate must be picky for genuine new entrants, but we don't want
          // to evict an incumbent that wobbled below the strict threshold
          // since the last scan — that's exactly the churn we're trying
          // to suppress. Pick mode per-market based on whether this id is
          // already active.
          const isIncumbent = activeMarketIds?.has(snapshot.market.conditionId) ?? false;
          const mode: ShieldGateMode = isIncumbent ? "incumbent" : "admit";
          const result = evaluate(snapshot, capitalPerMarket, activeMarketIds, activeBuyOrders, mode);
          if (result.ok) {
            configs.push(result.config);
          } else {
            skipped.push(result.skip);
          }
        }
        // Cache every enriched snapshot (healthy or skipped) for the fast
        // tick. Keyed by conditionId because that's what the engine works
        // with. Overwrites the previous slow-tick entry so stale book data
        // can't linger across cycles — if a market falls off the rewards API
        // entirely we let it age out via the normal absent-scan tolerance.
        snapshotCache.set(snapshot.market.conditionId, snapshot);
        enrichedIdsForCache.add(snapshot.market.conditionId);
      }
    }

    // Drop cache entries for markets that fell off the rewards API this
    // scan — no point holding an LpMarketConfig-less snapshot forever.
    //
    // Exception: keep entries for any currently-active market id, even if
    // the API didn't return it this scan (transient blip + grace period).
    // The fast tick can still re-evaluate them with the cached metadata
    // and a fresh order book; without this, an active market that's mid-
    // grace-period would be invisible to fast ticks until the next slow
    // refresh restores its API row.
    for (const id of [...snapshotCache.keys()]) {
      if (!enrichedIdsForCache.has(id) && !(activeMarketIds?.has(id) ?? false)) {
        snapshotCache.delete(id);
      }
    }

    log.info(
      { built: configs.length, skipped: skipped.length, cached: snapshotCache.size },
      "Market configs ready",
    );
    return { configs, skipped };
  }

  /**
   * Fast-tick re-evaluator. For each active market:
   *   1. Pull cached snapshot; skip if not cached (engine will catch up on
   *      the next slow tick).
   *   2. Re-fetch only the order book (cheap).
   *   3. Splice the fresh book into the cached snapshot and re-evaluate
   *      with the same `evaluate()` used by the slow tick.
   *
   * Bot open orders are refreshed once per call so the dump-liquidity
   * check strips our own resting BUY from the book (identical to the slow
   * path). activeBuyOrders lookup is O(1) per market.
   */
  async function refreshActiveSnapshots(
    capitalPerMarket: number,
    activeMarketIds: ReadonlySet<string>,
    /**
     * Live WS book accessor from the data-feed engine.
     * When provided, the fast scan uses the in-memory WS book (already used
     * by the order-manager) instead of making an extra HTTP fetch. This
     * eliminates the HTTP-vs-WS book discrepancy that could keep a market
     * active even when the order-manager consistently suppresses orders due
     * to zone_too_narrow or shield_unsatisfied conditions.
     * Falls back to HTTP when the WS book is absent for a market (e.g. the
     * feed hasn't delivered a snapshot yet).
     */
    getBook?: (marketId: string) => { bids: ReadonlyMap<number, number>; asks: ReadonlyMap<number, number> } | undefined,
  ): Promise<FetchMarketConfigsResult> {
    const configs: LpMarketConfig[] = [];
    const skipped: SkippedMarket[] = [];

    // Filter to active ids we actually have cached snapshots for.
    const cachedActive: Array<{ id: string; snap: MarketSnapshot }> = [];
    for (const id of activeMarketIds) {
      const snap = snapshotCache.get(id);
      if (snap !== undefined) cachedActive.push({ id, snap });
    }
    if (cachedActive.length === 0) {
      return { configs, skipped };
    }

    // Refresh bot open orders once. Non-fatal if it fails — fall back to
    // the cached snapshot's book with no strip, identical to the slow
    // path's warning behaviour.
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
    } catch (err) {
      log.warn({ error: err }, "fast-scan: failed to fetch open orders — using cached book unstripped");
    }

    // Parallel book refresh, bounded the same way as the slow tick batch.
    const FAST_BATCH = 10;
    for (let i = 0; i < cachedActive.length; i += FAST_BATCH) {
      const batch = cachedActive.slice(i, i + FAST_BATCH);
      const refreshed = await Promise.all(
        batch.map(async ({ id, snap }) => {
          const yesTokenId = snap.market.yesTokenId ?? snap.clobMarket?.yesTokenId;
          if (yesTokenId === undefined) {
            // No token id → cannot fetch book. Evaluate against cached
            // book (stale but the best we have). This is effectively a
            // no-op — stale book + unchanged metadata → same result as
            // last slow tick, which already kept this market active.
            return { id, snap };
          }

          // Prefer the live WS book (same source as the order-manager) so
          // that the fast-scan evaluation is always consistent with what the
          // order-manager sees. Fall back to HTTP only when the WS book is
          // absent (feed not yet initialised for this market).
          let nextBook: BookData | undefined;
          let nextBookFetchError: string | undefined;
          const wsBook = getBook?.(id);
          if (wsBook !== undefined && (wsBook.bids.size > 0 || wsBook.asks.size > 0)) {
            const bids: OrderbookLevel[] = [...wsBook.bids.entries()]
              .map(([price, size]) => ({ price, size }))
              .sort((a, b) => b.price - a.price); // descending
            const asks: OrderbookLevel[] = [...wsBook.asks.entries()]
              .map(([price, size]) => ({ price, size }))
              .sort((a, b) => a.price - b.price); // ascending
            nextBook = { yesBook: { bids, asks } };
          } else {
            // WS book unavailable — fall back to HTTP snapshot. Same error-
            // surfacing pattern as the slow scan: capture the failure so
            // evaluate() can route to a `book_fetch_failed` skip with the
            // cause attached, instead of the old silent `.catch(() => undefined)`
            // which made every transient HTTP/network failure look like a
            // genuine `shield_unsatisfiable` verdict on $0 depth.
            try {
              const yesBook = await clobAdapter.getOrderbook(yesTokenId);
              nextBook = { yesBook };
            } catch (err: unknown) {
              nextBookFetchError = err instanceof Error ? err.message : String(err);
              log.warn(
                {
                  conditionId: snap.market.conditionId,
                  title: snap.market.question,
                  yesTokenId,
                  error: nextBookFetchError,
                },
                "fast-scan: getOrderbook fallback failed — incumbent will be evaluated as book_fetch_failed",
              );
            }
          }

          // Splice fresh book into a new snapshot; other fields are reused
          // by reference — they're cache-owned, read-only from here on.
          // Carry forward bookFetchError ONLY when a fresh attempt failed —
          // a successful refresh clears any earlier error stored on the
          // cached snapshot.
          const freshSnap: MarketSnapshot = {
            ...snap,
            bookData: nextBook,
            bookFetchError: nextBook !== undefined ? undefined : nextBookFetchError,
          };
          // Write back so the next fast tick sees the latest book too.
          snapshotCache.set(id, freshSnap);
          return { id, snap: freshSnap };
        }),
      );

      for (const { snap } of refreshed) {
        // Fast scan only ever evaluates active markets (incumbents) — it
        // never adds. Always run in incumbent mode so a temporary depth
        // wobble doesn't churn a market off the active set between slow
        // ticks. Matches the order-manager's tolerant placement gate.
        const result = evaluate(snap, capitalPerMarket, activeMarketIds, activeBuyOrders, "incumbent");
        if (result.ok) {
          configs.push(result.config);
        } else {
          skipped.push(result.skip);
        }
      }
    }

    log.debug(
      { active: cachedActive.length, healthy: configs.length, evicted: skipped.length },
      "fast-scan: re-evaluated active snapshots",
    );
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
    refreshActiveSnapshots,
    fetchMarketEarnings,
  };
}
