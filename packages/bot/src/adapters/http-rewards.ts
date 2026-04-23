import type { LpMarketConfig } from "../domain/config";
import type { LogAdapter } from "../domain/log";
import type { HttpClobAdapter, ClobMarket } from "./http-clob";
import type { OrderbookLevel } from "../domain/market";
import type { Hex } from "viem";
import { z } from "zod";
import {
  computeShieldThreshold,
  lookupFromArray,
  canSatisfyBidShield as canSatisfyBidShieldPure,
  computeZoneBidDepthUsdc,
  computeZoneAskDepthUsdc,
  computeMarketShareFactor,
  computeQueueAheadUsdc,
  rewardsBoundaryTicks,
  shieldedBidPrice,
} from "../pure/depth-shield";
import { hasSufficientDumpLiquidity, stripBotBuyOrder } from "../pure/dump";
import { isMidpointSafeToQuote } from "../pure/lp-spread";
import {
  hasRewardsMinSize,
  hasVolumeData,
  isRewardPeriodActive,
  checkCapitalSufficiency,
  isEventScheduled,
  isEventNotStartingTooSoon,
  isMakerFeeAcceptable,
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
  type RawFillRiskTrade,
  type BidConsumingTrade,
} from "../pure/fill-risk";

/**
 * Time window (seconds) used to compute the fill-risk rate from real public
 * trades. We paginate the data-api `/trades` endpoint until we have walked
 * back this full window. If the API truncates before we reach the cutoff
 * the market is flagged as having incomplete volume data and is skipped
 * upstream — we never extrapolate or fall back to a partial window.
 */
const FILL_RISK_WINDOW_SEC = 43200;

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
 * trade in the last batch is still inside the 12h window, we have provably
 * incomplete coverage and the caller treats the market as having no volume
 * data (filtered out — never extrapolated).
 */
const TRADES_OFFSET_CAP = 4_000;

/**
 * Retry policy for the data-api `/trades` endpoint.
 *
 * Polymarket's data-api is Cloudflare-fronted and enforces a 200-req / 10-s
 * budget specifically on `/trades`. During a full scan we fire ~200+ of
 * these requests in quick succession and regularly trip the limit, causing
 * markets to be dropped from the candidate set as "incomplete_volume_data".
 *
 * These failures are transient — waiting a second and retrying almost
 * always succeeds. The retry uses truncated exponential backoff with FULL
 * jitter (AWS recommendation): each retry picks a uniform random delay in
 * `[0, min(base × 2^attempt, cap)]`. Full jitter — not ±20% — is critical
 * because during a 196-market scan all retries trip the window at roughly
 * the same moment; narrow jitter keeps them synchronised and the window
 * never drains. Uniform sampling across the whole backoff band spreads
 * retries out enough that some of them land in a cooler part of the next
 * rate-limit window. A `Retry-After` header (sent by Cloudflare on 429)
 * takes precedence over the computed backoff.
 *
 * Budget sizing: 6 attempts × up to 10s per backoff step means a single
 * failing market can span up to ~25s of retry, well past any single 10-s
 * Cloudflare window. 4 attempts / 3.5 s span was empirically not enough
 * in production — the window stayed hot through all the retries.
 *
 * Retriable conditions:
 *   • 429 Too Many Requests
 *   • 5xx server errors (502/503/504 from Cloudflare or origin)
 *   • Network/fetch exceptions (DNS blip, socket reset, etc.)
 *
 * Non-retriable (fail fast, surfaces immediately to caller):
 *   • 4xx other than 429 (malformed request won't improve)
 *   • 200 with non-array body (API bug or auth redirect — not transient)
 */
const TRADES_RETRY_MAX_ATTEMPTS = 6; // 1 initial + 5 retries
const TRADES_RETRY_BASE_MS = 500;
const TRADES_RETRY_CAP_MS = 10_000;

/**
 * Outcome of a single `/trades` page fetch after all retries are exhausted
 * (or on the first non-retriable failure). The pagination loop in
 * `fetchTrades12h` narrows on `kind` to decide whether to continue, emit a
 * final warn log, and propagate the `complete: false` signal upstream.
 */
type FetchTradesPageOutcome =
  | { kind: "ok"; rows: ReadonlyArray<Record<string, unknown>> }
  | { kind: "http_error"; status: number; statusText: string }
  | { kind: "threw"; error: unknown }
  | { kind: "non_array"; bodyType: string };

/**
 * Execute a single `/trades` request with exponential-backoff retry on
 * transient failures. See the retry-policy doc-block on the constants
 * above for the classification of retriable vs terminal outcomes.
 *
 * Intermediate retries log at info level with the attempt number and the
 * backoff delay so operators can diagnose sustained rate-limit pressure
 * without waiting for the terminal warn from the caller.
 */
async function fetchTradesPageWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  log: LogAdapter | undefined,
  ctx: { conditionId: string; offset: number },
  maxAttempts: number = TRADES_RETRY_MAX_ATTEMPTS,
  baseDelayMs: number = TRADES_RETRY_BASE_MS,
): Promise<FetchTradesPageOutcome> {
  let lastOutcome: FetchTradesPageOutcome = {
    kind: "threw",
    error: new Error("no attempts made"),
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let retryAfterMs: number | undefined;

    try {
      const res = await fetchImpl(url);
      if (res.ok) {
        const body: unknown = await res.json();
        if (!Array.isArray(body)) {
          // Non-array is a schema / auth redirect — not transient, don't retry.
          return { kind: "non_array", bodyType: typeof body };
        }
        return { kind: "ok", rows: body as ReadonlyArray<Record<string, unknown>> };
      }

      lastOutcome = {
        kind: "http_error",
        status: res.status,
        statusText: res.statusText,
      };

      const retriable = res.status === 429 || (res.status >= 500 && res.status < 600);
      if (!retriable) return lastOutcome;

      // Cloudflare sends Retry-After on 429. Honour it when present, clamped
      // to the cap so a mis-configured upstream can't stall us for minutes.
      // Zero is a valid value ("retry immediately"), so we accept >= 0.
      const retryAfter = res.headers.get("retry-after");
      if (retryAfter !== null) {
        const asInt = parseInt(retryAfter, 10);
        if (isFinite(asInt) && asInt >= 0) {
          retryAfterMs = Math.min(asInt * 1_000, TRADES_RETRY_CAP_MS);
        }
      }
    } catch (err) {
      lastOutcome = { kind: "threw", error: err };
    }

    // Last attempt — no delay, return whatever the last failure was.
    if (attempt === maxAttempts - 1) break;

    // Truncated-exponential backoff with FULL jitter: delay is uniform in
    // [0, exp_base]. With 196 markets retrying in lockstep, full jitter
    // decorrelates far better than narrow (±20%) jitter — we want some
    // retries to land early in the next rate-limit window and others to
    // land late, so the endpoint can drain. If Retry-After is present on
    // a 429, it overrides the computed base exactly (server knows best).
    const expBase = Math.min(baseDelayMs * 2 ** attempt, TRADES_RETRY_CAP_MS);
    const base = retryAfterMs ?? expBase;
    const jittered = retryAfterMs !== undefined ? base : Math.random() * base;
    const delayMs = Math.round(jittered);

    log?.info(
      {
        conditionId: ctx.conditionId,
        offset: ctx.offset,
        attempt: attempt + 1,
        nextDelayMs: delayMs,
        outcome: lastOutcome.kind,
        status: lastOutcome.kind === "http_error" ? lastOutcome.status : undefined,
      },
      "fetchTrades12h: retrying after transient failure",
    );

    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }

  return lastOutcome;
}

// ─── fetchTrades12h (module-level for testability) ──────────────────
//
// Lifted out of `createHttpRewardsAdapter` so tests can exercise the
// pagination state machine with an injected `fetchImpl` and deterministic
// `nowSec`, without having to build a full adapter around it. The closure
// inside the adapter is a thin shim that calls through with defaults.

export type FetchTrades12hOptions = {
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
  /**
   * Maximum retry attempts per page (1 = no retry). Test-only — defaults
   * to {@link TRADES_RETRY_MAX_ATTEMPTS}. Set to 1 in tests that exercise
   * the failure-mode return semantics to avoid real backoff delays.
   */
  retryMaxAttempts?: number;
  /**
   * Base backoff delay in ms for the first retry. Test-only — defaults to
   * {@link TRADES_RETRY_BASE_MS}. Set to 0 in tests to skip real waits.
   */
  retryBaseDelayMs?: number;
};

/**
 * Result of a 12h trade fetch.
 *
 * `complete: true` means one of the following held before we ran out of
 * pages:
 *   • the oldest trade in a batch was older than our 12h cutoff (we walked
 *     off the end of the window — every remaining page is older), or
 *   • the API returned fewer records than we asked for (end of history —
 *     we have literally every trade that exists for this market).
 *
 * `complete: false` means we hit the API's hard 4_000-record offset cap
 * while the oldest trade in the last batch was still inside the 12h
 * window. The caller treats this as "no volume data" — we do NOT
 * extrapolate from a partial window onto shield / fill-risk math.
 *
 * `undefined` return means the very first page failed (network error,
 * malformed response) — the market is treated as unavailable.
 */
export type Trades12hResult = {
  trades: ReadonlyArray<RawFillRiskTrade>;
  complete: boolean;
};

/**
 * Fetch all public trades for a market from data-api.polymarket.com over
 * the last `FILL_RISK_WINDOW_SEC` (12h).
 *
 * Pagination: data-api's `/trades` endpoint has no time filter — it sorts
 * newest-first and supports `offset` up to 3_000 (4_000 records total). We page in batches of
 * `TRADES_PAGE_SIZE` (1000) until one of the termination conditions fires
 * (see {@link Trades12hResult} doc for the complete vs incomplete split).
 *
 * Returns `undefined` on FIRST-page failure (data unavailable).
 */
export async function fetchTrades12h(
  conditionId: string,
  {
    fetchImpl = fetch,
    nowSec = Date.now() / 1000,
    log,
    retryMaxAttempts = TRADES_RETRY_MAX_ATTEMPTS,
    retryBaseDelayMs = TRADES_RETRY_BASE_MS,
  }: FetchTrades12hOptions = {},
): Promise<Trades12hResult | undefined> {
  const cutoffSec = nowSec - FILL_RISK_WINDOW_SEC;
  const collected: RawFillRiskTrade[] = [];
  let complete = false;

  for (let offset = 0; offset < TRADES_OFFSET_CAP; offset += TRADES_PAGE_SIZE) {
    const url =
      `https://data-api.polymarket.com/trades` +
      `?market=${encodeURIComponent(conditionId)}` +
      `&limit=${TRADES_PAGE_SIZE.toString()}` +
      `&offset=${offset.toString()}`;

    // Fetch this page with retry-on-transient (429/5xx/network errors).
    // `outcome` is a discriminated union over the four terminal states —
    // see FetchTradesPageOutcome for the classification.
    const outcome = await fetchTradesPageWithRetry(
      fetchImpl,
      url,
      log,
      { conditionId, offset },
      retryMaxAttempts,
      retryBaseDelayMs,
    );

    if (outcome.kind === "http_error") {
      log?.warn(
        {
          conditionId,
          offset,
          status: outcome.status,
          statusText: outcome.statusText,
          stage: offset === 0 ? "first_page" : "later_page",
        },
        "fetchTrades12h: non-OK response from data-api (retries exhausted)",
      );
      if (offset === 0) return undefined;
      // Subsequent-page failure — we cannot verify coverage so treat as
      // incomplete rather than silently trusting a partial window.
      return { trades: collected, complete: false };
    }
    if (outcome.kind === "threw") {
      log?.warn(
        {
          conditionId,
          offset,
          errorClass: outcome.error instanceof Error ? outcome.error.constructor.name : typeof outcome.error,
          errorMessage: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
          stage: offset === 0 ? "first_page" : "later_page",
        },
        "fetchTrades12h: fetch threw (retries exhausted)",
      );
      if (offset === 0) return undefined;
      return { trades: collected, complete: false };
    }
    if (outcome.kind === "non_array") {
      log?.warn(
        {
          conditionId,
          offset,
          bodyType: outcome.bodyType,
          stage: offset === 0 ? "first_page" : "later_page",
        },
        "fetchTrades12h: response body was not a JSON array",
      );
      if (offset === 0) return undefined;
      return { trades: collected, complete: false };
    }

    const json: unknown = outcome.rows;

    let oldestInBatch = Infinity;
    for (const raw of json as ReadonlyArray<Record<string, unknown>>) {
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

    const batchLen = (json as unknown[]).length;
    // Walked past the 12h cutoff — every older page would also be outside,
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
  bidVol12h?: number;
  depthBidUsdc?: number;
  depthAskUsdc?: number;
  /** USDC queued ahead of our order at the shielded placement tick. */
  queueAheadUsdc?: number;
  fillRisk?: number;
  marketShareFactor?: number;
  expectedDailyReward?: number;
  expectedFillsPerDay?: number;
  dumpCostPerDay?: number;
  feeCostPerDay?: number;
  compositeScore?: number;
  shieldUsdc?: number;
  reason:
    | "capital_too_low"
    | "starts_too_soon"
    | "no_event_schedule"
    | "clob_failed"
    | "token_ids"
    | "zone_too_narrow"
    | "shield_unsatisfiable"
    | "midpoint_out_of_range"
    | "high_maker_fee"
    | "thin_dump_book"
    | "incomplete_volume_data";
  /** For capital_too_low: the minimum order size required. */
  minOrderSize?: number;
  /** For capital_too_low: the minimum capitalPerMarket needed to trade this market. */
  capitalNeeded?: number;
  /** rewardsMaxSpread value in price units (post-÷100), attached to every skip for UI context. */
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
  /** Markets that passed pre-CLOB filters but were rejected in evaluate. */
  skipped: SkippedMarket[];
};

// ─── Adapter ─────────────────────────────────────────────────────────

export type HttpRewardsAdapterDeps = {
  apiConfig: { clobUrl: string };
  clobAdapter: HttpClobAdapter;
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
   * Fraction of the market's 12h bid-consuming notional used as the BUY-side depth shield.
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
   * Set to a large value (e.g. 10_000) to effectively disable the cap.
   */
  maxMakerFeeBps: number;
  /**
   * Maximum acceptable slippage for a dump FAK SELL, as a fraction of the fill price.
   * Used at scan time to pre-filter markets where the bid book is too thin to
   * safely dump a position: if the best bid level is the ONLY meaningful level
   * (no second level within maxDumpSlippage of bestBid), the market is skipped.
   *
   * Must match the value passed to the fill-handler-engine so that the scan-time
   * check and the runtime dump guard use the same tolerance.
   */
  maxDumpSlippage: number;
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
  minRatePerDay,
  allowedTagSlugs,
  skipMarketsStartingWithinMs,
  bypassMinOrderSizeCheck,
  depthShieldMultiplier = 0,
  depthShieldMinUsdc = 0,
  maxMakerFeeBps,
  maxDumpSlippage = 0,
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
   * 12h trade history — in a single object so callers can assemble snapshots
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
     * Result of the 12h trade fetch.
     *   • `undefined`       → first-page fetch failed (data unavailable).
     *   • `{ complete: false, ... }` → pagination truncated by API offset
     *       cap while still inside the 12h window. We do NOT extrapolate —
     *       the market is skipped with reason `incomplete_volume_data`.
     *   • `{ complete: true, trades: [] }` → genuine "no activity" signal
     *       (empty, or short-history market fully walked).
     *   • `{ complete: true, trades: [...] }` → full 12h coverage.
     */
    trades12h: Trades12hResult | undefined;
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
    shieldUsdc: number,
    botOrder?: { price: number; remainingSize: number },
  ): boolean {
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
  ): BuildResult {
    const { market, clobMarket, clobError, bookData, trades12h } = snapshot;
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
    // bid-consuming 12h notional directly from public trades:
    //   • YES taker-SELL hits the YES bid directly.
    //   • NO  taker-BUY  matches YES bid at (1 − q) under merged-book rules.
    //
    // We REQUIRE the full 12h trade history to compute this — no extrapolation
    // from a truncated window, no fallback to `volume24h/2`. A market we can't
    // measure is a market we don't trade: any partial sample would under-count
    // flow on high-activity markets (the exact case where the shield matters
    // most) and silently under-size the shield threshold.
    const yesTokenIdForRisk = market.yesTokenId ?? clobMarket?.yesTokenId;
    const noTokenIdForRisk = market.noTokenId ?? clobMarket?.noTokenId;

    // Reject: first-page fetch failed, or pagination truncated inside window.
    // This skip fires BEFORE any shield/fill-risk math so we never make a
    // decision with stale or partial volume data.
    if (trades12h === undefined || !trades12h.complete) {
      // Compute estimated display metrics for the scanner view.
      // These values are DISPLAY-ONLY — the market is still skipped for trading
      // because the full 12h trade history is required to size the shield safely.
      // fillRisk and expectedFillsPerDay remain 0 (they require complete trade data).
      //
      // bidVol12h estimate strategy:
      //   • trades12h defined (truncated pagination): compute the real bid-consuming
      //     notional from the partial trades we already fetched. This is a true
      //     lower bound — same formula as the normal path, just on an incomplete
      //     window. More accurate than any proxy for lightly-truncated fetches.
      //   • trades12h undefined (fetch failed entirely): fall back to volume24h/2
      //     since we have no trade-level data at all.
      let bidVol12hEstimate: number;
      if (trades12h !== undefined && yesTokenIdForRisk !== undefined && noTokenIdForRisk !== undefined) {
        const partialBidTrades = filterBidConsumingTrades(
          trades12h.trades,
          yesTokenIdForRisk,
          noTokenIdForRisk,
        );
        bidVol12hEstimate = sumBidConsumingNotional(partialBidTrades, FILL_RISK_WINDOW_SEC);
      } else {
        // Complete fetch failure — no trade data at all; use two-sided volume halved.
        bidVol12hEstimate = volume24h / 2;
      }

      const shieldUsdcEstimate = computeShieldThreshold(
        bidVol12hEstimate,
        depthShieldMultiplier,
        depthShieldMinUsdc,
      );

      // Compute queueAheadUsdc using the estimated shield so the scanner shows
      // a realistic queue position rather than the old depthShieldMinUsdc fallback.
      let estimatedQueueAheadUsdc: number | undefined;
      if (bookData?.yesBook && liveBestBid !== undefined && liveBestAsk !== undefined) {
        const rawBids = bookData.yesBook.bids;
        if (rawBids.length > 0) {
          const lookup = lookupFromArray(rawBids, tickSizeForDepth);
          const hypotheticalPrice = shieldedBidPrice(
            liveBestBid,
            liveBestBid,
            liveBestAsk,
            tickSizeForDepth,
            market.rewardsMaxSpread / 100,
            shieldUsdcEstimate,
            lookup,
          );
          if (hypotheticalPrice !== null) {
            estimatedQueueAheadUsdc = computeQueueAheadUsdc(
              liveBestBid,
              hypotheticalPrice,
              tickSizeForDepth,
              lookup,
            );
          } else {
            // Shield unsatisfiable even at estimated threshold: fall back to
            // depth at the best bid level (FIFO peers who would be ahead of us).
            estimatedQueueAheadUsdc = computeQueueAheadUsdc(
              liveBestBid,
              liveBestBid,
              tickSizeForDepth,
              lookup,
            );
          }
        }
      }

      // Market-share factor: use capitalPerMarket (same as the normal path).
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
              shieldUsdcEstimate,
              capitalPerMarket,
              false, // no active order — this market is being skipped
            )
          : 1;

      const estExpectedDailyReward = computeExpectedDailyReward(market.ratePerDay, estMarketShareFactor);
      // No fill-dependent costs: fillRisk=0 → expectedFillsPerDay=0 → dump/fee cost=0
      const estCompositeScore = computeCompositeScore(estExpectedDailyReward, 0, 0);

      const incompleteReason = trades12h === undefined ? "fetch_failed" : "offset_cap_truncated";
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          tradesCollected: trades12h?.trades.length ?? 0,
          reason: incompleteReason,
          bidVol12hEstimate,
          bidVol12hSource: trades12h !== undefined ? "partial_trades" : "volume24h_half",
          estExpectedDailyReward,
        },
        "Skipping market — 12h trade data incomplete (cannot size shield safely); using partial-trade estimate for display",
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
          // Estimated display metrics (partial trades used as bidVol12h source)
          bidVol12h: bidVol12hEstimate,
          depthBidUsdc,
          depthAskUsdc,
          shieldUsdc: shieldUsdcEstimate,
          marketShareFactor: estMarketShareFactor,
          expectedDailyReward: estExpectedDailyReward,
          fillRisk: 0,
          expectedFillsPerDay: 0,
          dumpCostPerDay: 0,
          feeCostPerDay: 0,
          compositeScore: estCompositeScore,
          ...(estimatedQueueAheadUsdc !== undefined ? { queueAheadUsdc: estimatedQueueAheadUsdc } : {}),
        },
      };
    }

    const bidTrades: ReadonlyArray<BidConsumingTrade> =
      yesTokenIdForRisk !== undefined && noTokenIdForRisk !== undefined
        ? filterBidConsumingTrades(trades12h.trades, yesTokenIdForRisk, noTokenIdForRisk)
        : [];

    const bidVol12h = sumBidConsumingNotional(bidTrades, FILL_RISK_WINDOW_SEC);

    // ── Shield sized against the flow that actually threatens us ──────
    // shield = max(bidVol12h × multiplier, depthShieldMinUsdc).
    //
    // The shield is the minimum in-zone depth we require ahead of us before
    // we'll place an order. Scales with bidVol12h so thin markets aren't
    // gated out by the same absolute threshold as thick markets.
    const shieldUsdc = computeShieldThreshold(bidVol12h, depthShieldMultiplier, depthShieldMinUsdc);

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
    let queueAheadUsdc = 0;
    if (bookData?.yesBook && liveBestBid !== undefined && liveBestAsk !== undefined) {
      const activeBuy = activeBuyOrders.get(market.yesTokenId ?? clobMarket?.yesTokenId ?? "");
      const rawBids = bookData.yesBook.bids;

      if (activeBuy !== undefined) {
        // Active order: strip our resting BUY so we don't count ourselves.
        const bidsForQueue = stripBotBuyOrder(rawBids, activeBuy.price, activeBuy.remainingSize);
        if (bidsForQueue.length > 0) {
          const bestBidForQueue = bidsForQueue[0]!.price;
          const lookupForQueue = lookupFromArray(bidsForQueue, tickSizeForDepth);
          queueAheadUsdc = computeQueueAheadUsdc(
            bestBidForQueue,
            activeBuy.price,
            tickSizeForDepth,
            lookupForQueue,
          );
        }
      } else if (rawBids.length > 0) {
        // No active order: compute where we would place via the shield walk,
        // then sum depth ahead of that hypothetical price.
        const lookup = lookupFromArray(rawBids, tickSizeForDepth);
        const hypotheticalPrice = shieldedBidPrice(
          liveBestBid,
          liveBestBid,
          liveBestAsk,
          tickSizeForDepth,
          market.rewardsMaxSpread / 100,
          shieldUsdc,
          lookup,
        );
        if (hypotheticalPrice !== null) {
          queueAheadUsdc = computeQueueAheadUsdc(
            liveBestBid,
            hypotheticalPrice,
            tickSizeForDepth,
            lookup,
          );
        } else {
          // Shield unsatisfiable (not enough depth to place even one tick below
          // best bid): fall back to depth AT the best bid level. These are the
          // FIFO peers who would be ahead of us in the queue if we placed there.
          // This gives the scanner a non-zero, honest queue-ahead value instead
          // of a misleading $0 for markets with clear book depth.
          queueAheadUsdc = computeQueueAheadUsdc(
            liveBestBid,
            liveBestBid,
            tickSizeForDepth,
            lookup,
          );
        }
      }
    }

    // ── Fill risk (queue-eats/hour) ────────────────────────────────────
    // 1 queue-eat/h ≈ 1 fill/h. Denominator is the real USDC ahead of us in
    // FIFO (independent of bidVol12h), so the ratio scales with actual flow
    // pressure rather than collapsing to a constant as the shield-based
    // denominator did.
    // Trade data is guaranteed complete at this point (truncation was
    // rejected above with reason=incomplete_volume_data), so fill-risk
    // always uses the full 12h window as the denominator.
    let fillRisk = 0;
    if (bidTrades.length > 0 && queueAheadUsdc > 0) {
      fillRisk = computeFillRiskQueueEatsPerHour(bidTrades, FILL_RISK_WINDOW_SEC, queueAheadUsdc);
    }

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
        : 1; // no book — shield_unsatisfiable will catch unworkable markets

    const expectedDailyReward = computeExpectedDailyReward(market.ratePerDay, marketShareFactor);
    const expectedFillsPerDay = computeExpectedFillsPerDay(fillRisk);
    const dumpCostPerDay = computeDumpCostPerDay(
      expectedFillsPerDay,
      capitalPerMarket,
      maxDumpSlippage ?? 0,
    );
    // Maker fee comes from the CLOB; before enrichment we have no value, so
    // pass 0 (most reward markets are 0 bps anyway, and any non-zero-fee
    // market is filtered out further down by the maxMakerFeeBps guard).
    const makerFeeBpsForCost = clobMarket?.makerFeeRate ?? 0;
    const feeCostPerDay = computeFeeCostPerDay(
      expectedFillsPerDay,
      capitalPerMarket,
      makerFeeBpsForCost,
    );
    const compositeScore = computeCompositeScore(
      expectedDailyReward,
      dumpCostPerDay,
      feeCostPerDay,
    );

    const baseSkip = {
      conditionId: market.conditionId,
      title: market.question,
      rewardScore: market.rewardScore,
      ratePerDay: market.ratePerDay,
      competitiveness: market.competitiveness,
      volume24h,
      bidVol12h,
      depthBidUsdc,
      depthAskUsdc,
      queueAheadUsdc,
      fillRisk,
      marketShareFactor,
      expectedDailyReward,
      expectedFillsPerDay,
      dumpCostPerDay,
      feeCostPerDay,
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
    const gameStartTime = clobMarket.gameStartTime;
    if (!isEventScheduled(gameStartTime)) {
      log.debug(
        { conditionId: market.conditionId },
        "Skipping market — no scheduled event date",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "no_event_schedule" } };
    }

    // Guard: skip markets that start too soon (or have already started).
    if (!isEventNotStartingTooSoon(gameStartTime, skipMarketsStartingWithinMs)) {
      const msUntilStart = new Date(gameStartTime).getTime() - Date.now();
      const threshold = skipMarketsStartingWithinMs;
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

    const botOrderForShield = activeBuyOrders.get(yesTokenId);
    if (!canSatisfyBidShield(bookData, market.rewardsMaxSpread / 100, clobMarket.tickSize, shieldUsdc, botOrderForShield)) {
      log.debug(
        {
          conditionId: market.conditionId,
          title: market.question,
          depthShieldUsdc: Math.round(shieldUsdc),
          bidVol12h: Math.round(bidVol12h),
          volume24h: Math.round(volume24h),
          tickSize: clobMarket.tickSize,
          rewardsMaxSpread: (market.rewardsMaxSpread / 100).toFixed(4),
        },
        "Skipping market — shield unsatisfiable (insufficient in-zone bid depth)",
      );
      return { ok: false, skip: { ...clobBaseSkip, reason: "shield_unsatisfiable" } };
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
      eventStartTime: clobMarket.gameStartTime,
      // Maker fee rate in bps — must match the signed order or exchange rejects it.
      // LP reward markets are almost always 0; carry the real value from the CLOB.
      makerFeeRate: clobMarket.makerFeeRate,
      volume24h,
      bidVol12h,
      depthBidUsdc,
      depthAskUsdc,
      queueAheadUsdc,
      fillRisk,
      marketShareFactor,
      expectedDailyReward,
      expectedFillsPerDay,
      dumpCostPerDay,
      feeCostPerDay,
      compositeScore,
      shieldUsdc,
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
   * Hoisted hard-filter gate. Applied on the slow tick BEFORE fetchTrades12h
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
      eventStartTime: clobMarket.gameStartTime,
      minOrderSize: rewardsMinSize,
    } as const;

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

    // Skip markets without a scheduled event date. Mirrors evaluate() — see
    // the detailed rationale there. Hoisting this into preFilter avoids a
    // wasted /trades fetch for markets that evaluate() would reject anyway.
    const gameStartTime = clobMarket.gameStartTime;
    if (!isEventScheduled(gameStartTime)) {
      return { proceed: false, skip: { ...clobBase, reason: "no_event_schedule" } };
    }
    if (!isEventNotStartingTooSoon(gameStartTime, skipMarketsStartingWithinMs)) {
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

    if (!isMakerFeeAcceptable(clobMarket.makerFeeRate, maxMakerFeeBps)) {
      return {
        proceed: false,
        skip: {
          ...clobBase,
          reason: "high_maker_fee",
          makerFeeRate: clobMarket.makerFeeRate,
        },
      };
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
    const CLOB_BATCH_SIZE = 5;
    const configs: LpMarketConfig[] = [];
    const skipped: SkippedMarket[] = [];
    // Tracks every conditionId evaluated this slow tick so the cache can
    // drop entries for markets that fell off the rewards API.
    const enrichedIdsForCache = new Set<string>();

    for (let i = 0; i < cheapFiltered.length; i += CLOB_BATCH_SIZE) {
      const batch = cheapFiltered.slice(i, i + CLOB_BATCH_SIZE);

      const enriched = await Promise.all(
        batch.map(async (market) => {
          // ── Stage 1: CLOB market (needed before book, which requires yesTokenId).
          const clobResult = await clobAdapter.getMarket(market.conditionId);
          const clobMarket = clobResult.ok ? clobResult.market : undefined;
          const clobError = !clobResult.ok ? clobResult.error : undefined;

          // ── Stage 2: order book.
          // POST /books returns the full MERGED order book (both YES and NO token
          // orders unified), so a single fetch is sufficient.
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
              trades12h: undefined,
              preSkip: gate.skip,
            };
          }

          // ── Stage 4: trade history (only for survivors).
          // Trade fetch internally paginates up to the 10k API cap with 6-attempt
          // exponential backoff on 429/5xx/network errors.
          const trades12h = await fetchTrades12h(market.conditionId, { log });
          return {
            market,
            clobMarket,
            clobError,
            bookData,
            trades12h,
            preSkip: undefined as SkippedMarket | undefined,
          };
        }),
      );

      for (const item of enriched) {
        const { preSkip, ...snapshot } = item;
        if (preSkip !== undefined) {
          skipped.push(preSkip);
        } else {
          const result = evaluate(snapshot, capitalPerMarket, activeMarketIds, activeBuyOrders);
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
            // WS book unavailable — fall back to HTTP snapshot.
            const yesBook = await clobAdapter.getOrderbook(yesTokenId).catch(() => undefined);
            nextBook = yesBook ? { yesBook } : undefined;
          }

          // Splice fresh book into a new snapshot; other fields are reused
          // by reference — they're cache-owned, read-only from here on.
          const freshSnap: MarketSnapshot = { ...snap, bookData: nextBook };
          // Write back so the next fast tick sees the latest book too.
          snapshotCache.set(id, freshSnap);
          return { id, snap: freshSnap };
        }),
      );

      for (const { snap } of refreshed) {
        const result = evaluate(snap, capitalPerMarket, activeMarketIds, activeBuyOrders);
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
