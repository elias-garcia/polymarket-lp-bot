export const dynamic = "force-dynamic";

import { createHmac } from "crypto";
import { getDb } from "@/lib/db";
import { getPolyCredentials, type PolyCredentials } from "@/lib/env";
import {
  marketConfigs,
  marketRuntimeState,
  lpSpreadEvents,
  fillEvents,
  lpDumpCompletedEvents,
  scannerCandidates,
} from "@polymarket/shared/schema";
import { and, desc, eq, not, gte, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import {
  computeCashflowPnl,
  fetchAllActivity,
  tradesFromActivity,
  midnightUtcSeconds,
} from "@/lib/activity-pnl";

/**
 * GET /api/cockpit
 *
 * Hybrid approach:
 *   - Live Polymarket API calls for: order book depth, our open orders, wallet earnings
 *   - DB for: runtime state (P&L, circuit breaker), fill/dump counts, spread history
 *
 * This means the cockpit works immediately on first boot — no need to wait
 * for the rewards tracker or spread events to accumulate.
 */

// ─── HMAC signing ─────────────────────────────────────────────────

function buildL2Headers(
  creds: PolyCredentials,
  method: string,
  path: string,
  body?: string,
  opts: {
    /** Override the address sent in POLY_ADDRESS. Default: creds.address (EOA). */
    addressOverride?: string;
    /**
     * Override POLY_SIGNATURE_TYPE. Default: creds.signatureType.
     * The rewards endpoints only accept type 0 (EOA), even for Gnosis Safe wallets —
     * you authenticate as the EOA and pass the Safe address as a query param instead.
     */
    signatureTypeOverride?: number;
  } = {},
): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000);
  let message = `${timestamp.toString()}${method}${path}`;
  if (body !== undefined) message += body;

  const normalizedSecret = creds.apiSecret.replace(/-/g, "+").replace(/_/g, "/");
  const key = Buffer.from(normalizedSecret, "base64");
  const hmac = createHmac("sha256", key);
  hmac.update(message);
  const signature = hmac.digest("base64").replace(/\+/g, "-").replace(/\//g, "_");

  return {
    "Content-Type": "application/json",
    POLY_ADDRESS: opts.addressOverride ?? creds.address,
    POLY_SIGNATURE: signature,
    POLY_TIMESTAMP: timestamp.toString(),
    POLY_API_KEY: creds.apiKey,
    POLY_PASSPHRASE: creds.apiPassphrase,
    POLY_SIGNATURE_TYPE: String(opts.signatureTypeOverride ?? creds.signatureType),
  };
}

// ─── Live Polymarket fetchers ──────────────────────────────────────

type BookLevel = { price: number; size: number };
type LiveBook = { bids: BookLevel[]; asks: BookLevel[] };

/** Fetch merged YES-token order book. Returns top 10 levels each side. */
async function fetchLiveBook(
  clobUrl: string,
  tokenId: string,
): Promise<LiveBook | null> {
  try {
    const res = await fetch(`${clobUrl}/books`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([{ token_id: tokenId }]),
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{
      bids: Array<{ price: string; size: string }>;
      asks: Array<{ price: string; size: string }>;
    }>;
    const book = data[0];
    if (!book) return null;

    const bids = [...book.bids]
      .map((l) => ({ price: parseFloat(l.price), size: parseFloat(l.size) }))
      .sort((a, b) => b.price - a.price) // descending — best bid first
      .slice(0, 10);

    const asks = [...book.asks]
      .map((l) => ({ price: parseFloat(l.price), size: parseFloat(l.size) }))
      .sort((a, b) => a.price - b.price) // ascending — best ask first
      .slice(0, 10);

    return { bids, asks };
  } catch {
    return null;
  }
}

type OpenOrder = {
  id: string;
  tokenId: string;
  side: "BUY" | "SELL";
  price: number;
  sizeRemaining: number;
};

/** Fetch all open orders for the authenticated user. */
async function fetchOpenOrders(
  clobUrl: string,
  creds: PolyCredentials,
): Promise<{ orders: OpenOrder[]; error: string | null }> {
  const TIMEOUT_MS = 4_000;
  return withHardTimeout(_fetchOpenOrders(clobUrl, creds), TIMEOUT_MS, { orders: [], error: `orders timed out after ${TIMEOUT_MS.toString()}ms` });
}

async function _fetchOpenOrders(
  clobUrl: string,
  creds: PolyCredentials,
): Promise<{ orders: OpenOrder[]; error: string | null }> {
  try {
    const path = "/data/orders";
    const headers = buildL2Headers(creds, "GET", path);
    const INITIAL_CURSOR = "MA=="; // start-of-pagination cursor (matches clob-client)
    const END_CURSOR = "LTE=";     // signals last page reached
    let cursor = INITIAL_CURSOR;
    const orders: OpenOrder[] = [];

    while (cursor !== END_CURSOR) {
      const url = `${clobUrl}${path}?next_cursor=${encodeURIComponent(cursor)}`;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(2_000) });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const msg = `GET ${path} → ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 120)}` : ""}`;
        console.error(`[cockpit] fetchOpenOrders failed: ${msg}`);
        return { orders, error: msg };
      }

      const page = (await res.json()) as {
        data: Array<{
          id: string;
          asset_id: string;
          side: string;
          price: string;
          original_size: string;
          size_matched: string;
        }>;
        next_cursor: string;
      };

      for (const o of page.data) {
        const sizeRemaining = parseFloat(o.original_size) - parseFloat(o.size_matched);
        if (sizeRemaining > 0) {
          orders.push({
            id: o.id,
            tokenId: o.asset_id,
            side: o.side === "BUY" ? "BUY" : "SELL",
            price: parseFloat(o.price),
            sizeRemaining,
          });
        }
      }

      cursor = page.next_cursor;
    }

    return { orders, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[cockpit] fetchOpenOrders threw: ${msg}`);
    return { orders: [], error: msg };
  }
}

type WalletEarning = {
  conditionId: string;
  earningPercentage: number;
  earningsUsdc: number;
  ratePerDay: number;
};

/**
 * Hard timeout wrapper using setTimeout — works regardless of whether AbortSignal
 * is properly supported by the underlying fetch implementation in this environment.
 */
function withHardTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const race = Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]);
  return race;
}

// ─── Earnings cache (stale-while-revalidate) ───────────────────────
// The rewards endpoint is slow (9-15s). We cache a successful response
// for 90s and serve it instantly on subsequent requests, while refreshing
// in the background. The first cold call must wait for the fetch.

type EarningsResult = { earnings: WalletEarning[]; error: string | null };

let _earningsCacheData: EarningsResult | null = null;
let _earningsCacheExpiry = 0;
let _earningsFetchInFlight: Promise<EarningsResult> | null = null;

/** Fetch per-wallet, per-market reward earnings for today (single page only). */
async function fetchWalletEarnings(
  clobUrl: string,
  creds: PolyCredentials,
): Promise<EarningsResult> {
  // ── 1. Cache hit — serve immediately ──────────────────────────────
  if (_earningsCacheData !== null && Date.now() < _earningsCacheExpiry) {
    return _earningsCacheData;
  }

  // ── 2. Already fetching — if we have stale cache, serve it and let
  //       the in-flight request refresh the cache in the background.
  //       If no cache at all, wait for the in-flight request. ─────────
  if (_earningsFetchInFlight !== null) {
    if (_earningsCacheData !== null) {
      return _earningsCacheData;
    }
    return _earningsFetchInFlight;
  }

  // ── 3. Start a new fetch ───────────────────────────────────────────
  const TIMEOUT_MS = 15_000; // endpoint can take 9-12s

  // The rewards endpoints only accept POLY_SIGNATURE_TYPE=0 (EOA HMAC auth).
  // For Gnosis Safe wallets the Safe address goes in as a query param instead.
  // This matches exactly what Polymarket's own UI sends (from the network tab):
  //   POLY_ADDRESS  = EOA (signs the request)
  //   makerAddress  = Safe/proxy wallet (whose rewards to look up)
  //   signatureType = 0 always — the rewards API doesn't accept type 2
  const makerAddress = creds.proxyAddress ?? creds.address;

  const doFetch = async (): Promise<EarningsResult> => {
    try {
      const date = new Date().toISOString().slice(0, 10);

      // ── per-market breakdown ────────────────────────────────────────
      // Endpoint: polymarket.com/api/rewards/markets → CLOB /rewards/user/markets
      // onlyOpenOrders=true — server-side filter to only active markets (much faster).
      const marketsPath = `/rewards/user/markets`;
      const marketsUrl =
        `https://polymarket.com/api/rewards/markets` +
        `?requestPath=${encodeURIComponent(marketsPath)}` +
        `&date=${date}` +
        `&makerAddress=${makerAddress}` +
        `&authenticationType=eoa` +
        `&onlyOpenOrders=true` +
        `&nextCursor=MA%3D%3D` +
        `&sponsored=true`;

      const marketsHeaders = buildL2Headers(creds, "GET", marketsPath, undefined, {
        signatureTypeOverride: 0,
      });
      // Polymarket's proxy endpoint expects the l2Headers as a JSON query param
      const marketsUrlWithAuth =
        marketsUrl + `&l2Headers=${encodeURIComponent(JSON.stringify(marketsHeaders))}`;

      const res = await fetch(marketsUrlWithAuth);
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const msg = `GET /rewards/markets → ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 200)}` : ""}`;
        console.error(`[cockpit] fetchWalletEarnings failed: ${msg}`);
        return { earnings: [], error: msg };
      }

      const page = (await res.json()) as {
        data: Array<{
          condition_id: string;
          earning_percentage: number;
          earnings?: Array<{ earnings: number; asset_rate: number }>;
          rewards_config?: Array<{ rate_per_day: number }>;
        }>;
        next_cursor: string;
      };

      const earnings: WalletEarning[] = page.data.map((item) => ({
        conditionId: item.condition_id,
        earningPercentage: item.earning_percentage,
        earningsUsdc: item.earnings?.reduce((sum, e) => sum + e.earnings * e.asset_rate, 0) ?? 0,
        ratePerDay: item.rewards_config?.reduce((sum, c) => sum + c.rate_per_day, 0) ?? 0,
      }));

      const hasMore = page.next_cursor !== "LTE=" && page.next_cursor !== "";

      return { earnings, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cockpit] fetchWalletEarnings threw: ${msg}`);
      return { earnings: [], error: msg };
    }
  };

  _earningsFetchInFlight = withHardTimeout(
    doFetch(),
    TIMEOUT_MS,
    { earnings: [], error: `rewards timed out after ${TIMEOUT_MS.toString()}ms` },
  ).then((result) => {
    _earningsFetchInFlight = null;
    // Only cache on success (non-error, non-empty)
    if (result.error === null && result.earnings.length > 0) {
      _earningsCacheData = result;
      _earningsCacheExpiry = Date.now() + 90_000; // 90s TTL
    }
    return result;
  });

  // If we have stale data, serve it immediately and let the fetch refresh in background
  if (_earningsCacheData !== null) {
    return _earningsCacheData;
  }

  // Cold start — must wait for the first fetch
  return _earningsFetchInFlight;
}

// ─── Total earnings (all markets today, including exited ones) ─────

let _totalEarningsCacheValue: number | null = null;
let _totalEarningsCacheExpiry = 0;
let _totalEarningsFetchInFlight: Promise<{ total: number; error: string | null }> | null = null;

/**
 * Fetch today's total USDC earned across ALL markets (not just ones with open orders).
 * Uses polymarket.com/api/rewards/totalEarnings → CLOB /rewards/user/total.
 * Separate from per-market data because the markets endpoint uses onlyOpenOrders=true
 * which misses markets we've already exited today.
 */
async function fetchTotalEarnings(
  creds: PolyCredentials,
): Promise<{ total: number; error: string | null }> {
  // Cache hit
  if (_totalEarningsCacheValue !== null && Date.now() < _totalEarningsCacheExpiry) {
    return { total: _totalEarningsCacheValue, error: null };
  }

  // Deduplicate in-flight
  if (_totalEarningsFetchInFlight !== null) {
    if (_totalEarningsCacheValue !== null) {
      return { total: _totalEarningsCacheValue, error: null };
    }
    return _totalEarningsFetchInFlight;
  }

  const TIMEOUT_MS = 15_000;
  const makerAddress = creds.proxyAddress ?? creds.address;

  const doFetch = async (): Promise<{ total: number; error: string | null }> => {
    try {
      const date = new Date().toISOString().slice(0, 10);
      const requestPath = `/rewards/user/total`;

      // Build headers with EOA signing and forced type 0 (same rule as markets endpoint)
      const l2Headers = buildL2Headers(creds, "GET", requestPath, undefined, {
        signatureTypeOverride: 0,
      });

      // proxy= param (not makerAddress=) is what the totalEarnings endpoint uses
      const url =
        `https://polymarket.com/api/rewards/totalEarnings` +
        `?requestPath=${encodeURIComponent(requestPath)}` +
        `&date=${date}` +
        `&proxy=${makerAddress}` +
        `&authenticationType=eoa` +
        `&sponsored=true` +
        `&l2Headers=${encodeURIComponent(JSON.stringify(l2Headers))}`;

      const res = await fetch(url);
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const msg = `/rewards/totalEarnings → ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 200)}` : ""}`;
        console.error(`[cockpit] fetchTotalEarnings failed: ${msg}`);
        return { total: 0, error: msg };
      }

      // Response: Array<{ earnings: number; asset_rate: number; ... }>
      // Total USDC = Σ earnings * asset_rate across all rows.
      const rows = (await res.json()) as Array<{ earnings?: number; asset_rate?: number }>;
      const total = Array.isArray(rows)
        ? rows.reduce((sum, r) => sum + (r.earnings ?? 0) * (r.asset_rate ?? 1), 0)
        : 0;

      return { total, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cockpit] fetchTotalEarnings threw: ${msg}`);
      return { total: 0, error: msg };
    }
  };

  _totalEarningsFetchInFlight = withHardTimeout(
    doFetch(),
    TIMEOUT_MS,
    { total: 0, error: `totalEarnings timed out after ${TIMEOUT_MS.toString()}ms` },
  ).then((result) => {
    _totalEarningsFetchInFlight = null;
    if (result.error === null) {
      _totalEarningsCacheValue = result.total;
      _totalEarningsCacheExpiry = Date.now() + 90_000;
    }
    return result;
  });

  if (_totalEarningsCacheValue !== null) {
    return { total: _totalEarningsCacheValue, error: null };
  }

  return _totalEarningsFetchInFlight;
}

// ─── Public market trades ─────────────────────────────────────────

export type MarketTrade = {
  id: string;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  timestamp: string;
};

/**
 * Fetch recent public trades from data-api.polymarket.com (different host from CLOB).
 * Wrapped in a hard Promise.race timeout so a slow/unresponsive DNS for that domain
 * cannot block the cockpit route — AbortSignal alone doesn't cancel DNS resolution.
 */
async function fetchMarketTrades(conditionId: string): Promise<MarketTrade[]> {
  const TRADE_TIMEOUT_MS = 1_500;

  const fetchPromise = (async (): Promise<MarketTrade[]> => {
    try {
      const url = `https://data-api.polymarket.com/trades?market=${encodeURIComponent(conditionId)}&limit=20`;
      const res = await fetch(url, { signal: AbortSignal.timeout(TRADE_TIMEOUT_MS) });
      if (!res.ok) return [];
      const json = (await res.json()) as unknown;
      const rows: Array<{
        id?: string; side?: string;
        price?: number | string; size?: number | string;
        timestamp?: number | string;
      }> = Array.isArray(json) ? (json as typeof rows) : [];
      return rows
        .filter((t) => t.price !== undefined && t.size !== undefined)
        .map((t, i) => {
          const rawTs = t.timestamp;
          let isoTs: string;
          if (rawTs === undefined || rawTs === null) {
            isoTs = new Date().toISOString();
          } else if (typeof rawTs === "number") {
            isoTs = new Date(rawTs * 1_000).toISOString();
          } else if (/^\d{9,13}$/.test(rawTs)) {
            isoTs = new Date(rawTs.length <= 10 ? parseInt(rawTs) * 1_000 : parseInt(rawTs)).toISOString();
          } else {
            isoTs = rawTs;
          }
          return {
            id: t.id ?? String(i),
            side: String(t.side ?? "BUY").toUpperCase() === "BUY" ? "BUY" : "SELL",
            price: typeof t.price === "number" ? t.price : parseFloat(String(t.price ?? "0")),
            size: typeof t.size === "number" ? t.size : parseFloat(String(t.size ?? "0")),
            timestamp: isoTs,
          };
        });
    } catch {
      return [];
    }
  })();

  // Hard ceiling — if the fetch (including DNS) takes longer than TRADE_TIMEOUT_MS,
  // resolve with an empty array rather than blocking the whole cockpit response.
  const timeoutPromise = new Promise<MarketTrade[]>((resolve) =>
    setTimeout(() => resolve([]), TRADE_TIMEOUT_MS),
  );

  return Promise.race([fetchPromise, timeoutPromise]);
}

// ─── Depth shield ─────────────────────────────────────────────────

// ─── Real-time reward share ────────────────────────────────────────

/**
 * Compute our real-time market share using actual open orders + live YES book.
 *
 * Implements Polymarket's exact Q_min scoring formula:
 *
 *   Q_one_i  = maker i's weighted depth on the bid side (YES bids + NO asks)
 *   Q_two_i  = maker i's weighted depth on the ask side (YES asks + NO bids)
 *   Q_min_i  = max( min(Q_one_i, Q_two_i),  max(Q_one_i, Q_two_i) / c )
 *              where c = 3  (single-sided LP penalty constant)
 *
 *   share_i  = Q_min_i / Σ Q_min_j   (summed across all makers in the pool)
 *
 * The merged YES book returned by POST /books already maps NO orders to their
 * YES-equivalent price (NO bid at p → YES ask at 1−p, NO ask at p → YES bid
 * at 1−p), so bids = Σ Q_one_j and asks = Σ Q_two_j across all makers.
 *
 * We compute the exact Q_min_ours from our own open orders (split by side),
 * and approximate the pool total as Q_min_pool = max(min(bidQ, askQ), max(bidQ, askQ)/c)
 * — which equals Σ Q_min_j when the pool is uniformly balanced or uniformly
 * one-sided. For mixed pools it's an approximation, but it always applies the
 * same single-sided penalty as Polymarket rather than the old bid_Q+ask_Q sum.
 *
 * Order-side mapping:
 *   YES BUY  at p  → Q_one (bid side)
 *   YES SELL at p  → Q_two (ask side)
 *   NO  SELL at p  → equivalent YES bid at (1−p) → Q_one
 *   NO  BUY  at p  → equivalent YES ask at (1−p) → Q_two
 *
 * Returns 0 when live book or orders are unavailable, or when pool Q_min = 0.
 */
function computeRealtimeShareFactor(
  liveBook: LiveBook | null,
  orders: OpenOrder[],         // pre-filtered to this market's YES + NO tokens
  yesTokenId: string,
  noTokenId: string,
  rewardsMaxSpread: number,    // in price units (e.g. 0.025 for a 2.5% zone)
): number {
  if (!liveBook || orders.length === 0) return 0;

  const { bids, asks } = liveBook;
  if (bids.length === 0 && asks.length === 0) return 0;

  const bestBid = bids[0]?.price;
  const bestAsk = asks[0]?.price;
  if (bestBid === undefined || bestAsk === undefined) return 0;

  const mid = (bestBid + bestAsk) / 2;
  const v = rewardsMaxSpread;
  if (v <= 0) return 0;

  // S(v,s) weight for a single price level: ((v − s) / v)²
  // Returns 0 when the level is outside the rewards zone (s ≥ v).
  function w(price: number): number {
    const s = Math.abs(mid - price);
    if (s >= v) return 0;
    return Math.pow((v - s) / v, 2);
  }

  // Pool totals: bids = Σ Q_one_j, asks = Σ Q_two_j  (all makers in merged book)
  let bidQ = 0;
  let askQ = 0;
  for (const lvl of bids) bidQ += w(lvl.price) * lvl.size;
  for (const lvl of asks) askQ += w(lvl.price) * lvl.size;

  // Pool Q_min — applies the single-sided penalty at the pool level.
  const SINGLE_SIDED_PENALTY = 3;
  const poolQMin = Math.max(
    Math.min(bidQ, askQ),
    Math.max(bidQ, askQ) / SINGLE_SIDED_PENALTY,
  );
  if (poolQMin === 0) return 0;

  // Our orders: split into Q_one_ours (bid side) and Q_two_ours (ask side).
  let qOneOurs = 0; // YES BUY orders + NO SELL orders (YES-bid equivalent)
  let qTwoOurs = 0; // YES SELL orders + NO BUY orders (YES-ask equivalent)

  for (const order of orders) {
    let effectiveYesPrice: number;
    let isBidSide: boolean;

    if (order.tokenId === yesTokenId) {
      effectiveYesPrice = order.price;
      isBidSide = order.side === "BUY";  // YES BUY → Q_one
    } else if (order.tokenId === noTokenId) {
      // NO orders map to the complementary YES price.
      effectiveYesPrice = Math.round((1 - order.price) * 100) / 100;
      isBidSide = order.side === "SELL"; // NO SELL → YES bid equiv → Q_one
    } else {
      continue;
    }

    const contribution = w(effectiveYesPrice) * order.sizeRemaining;
    if (isBidSide) {
      qOneOurs += contribution;
    } else {
      qTwoOurs += contribution;
    }
  }

  // Our Q_min — exact per Polymarket formula (orders already in book → no double-counting).
  const qMinOurs = Math.max(
    Math.min(qOneOurs, qTwoOurs),
    Math.max(qOneOurs, qTwoOurs) / SINGLE_SIDED_PENALTY,
  );

  return qMinOurs / poolQMin;
}

// ─── Route handler ────────────────────────────────────────────────

export async function GET(): Promise<Response> {
  try {
    const db = getDb();
    const creds = await getPolyCredentials();
    const clobUrl = creds?.clobUrl ?? "https://clob.polymarket.com";
    const twentyFourHoursAgo = new Date(midnightUtcSeconds() * 1000);

    // ── DB queries ────────────────────────────────────────────────
    const [
      configs,
      recentFillTrippedRows,
      states,
      recentSpreads,
      fillCountRows,
      dumpCostRows,
      totalFillRow,
      totalSpreadCostRow,
      latestVolumeRows,
    ] = await Promise.all([
      db
        .select()
        .from(marketConfigs)
        .where(
          and(
            not(eq(marketConfigs.status, "DISABLED")),
            not(eq(marketConfigs.status, "FILL_TRIPPED")),
          ),
        )
        .orderBy(desc(marketConfigs.rewardScore)),

      // Separate query for fill-tripped markets — only those tripped in the
      // last 24h so the banner auto-dismisses after the session is stale.
      db
        .select({
          marketId: marketConfigs.marketId,
          title: marketConfigs.title,
          trippedAt: marketConfigs.updatedAt,
        })
        .from(marketConfigs)
        .where(
          and(
            eq(marketConfigs.status, "FILL_TRIPPED"),
            gte(marketConfigs.updatedAt, new Date(midnightUtcSeconds() * 1000)),
          ),
        )
        .orderBy(desc(marketConfigs.updatedAt)),

      db.select().from(marketRuntimeState),

      db
        .select()
        .from(lpSpreadEvents)
        .where(gte(lpSpreadEvents.timestamp, twentyFourHoursAgo))
        .orderBy(lpSpreadEvents.timestamp),

      db.execute<{ market_id: string; fill_count: string }>(sql`
        SELECT market_id, COUNT(*)::int AS fill_count
        FROM fill_events
        GROUP BY market_id
      `),

      db.execute<{ market_id: string; dump_count: string; total_dump_cost: string }>(sql`
        SELECT market_id,
               COUNT(*)::int                          AS dump_count,
               COALESCE(SUM(spread_cost::numeric), 0) AS total_dump_cost
        FROM lp_dump_completed_events
        GROUP BY market_id
      `),

      db.execute<{ total: string }>(sql`
        SELECT COUNT(*)::int AS total FROM fill_events
      `),

      db.execute<{ total: string }>(sql`
        SELECT COALESCE(SUM(spread_cost::numeric), 0) AS total FROM lp_dump_completed_events
      `),

      // Latest scanner-derived metrics per market (most recent scan wins).
      db.execute<{
        market_id: string;
        volume_24h: string;
        bid_vol_24h: string;
        fill_risk: string;
        market_share_factor: string;
        expected_daily_reward: string;
        expected_fills_per_day: string;
        dump_cost_per_day: string;
        fee_cost_per_day: string;
        composite_score: string;
        shield_usdc: string;
        queue_ahead_usdc: string;
      }>(sql`
        SELECT DISTINCT ON (market_id) market_id, volume_24h,
               COALESCE(bid_vol_24h, 0) AS bid_vol_24h,
               fill_risk,
               COALESCE(market_share_factor, 0) AS market_share_factor,
               COALESCE(expected_daily_reward, 0) AS expected_daily_reward,
               COALESCE(expected_fills_per_day, 0) AS expected_fills_per_day,
               COALESCE(dump_cost_per_day, 0) AS dump_cost_per_day,
               COALESCE(fee_cost_per_day, 0) AS fee_cost_per_day,
               COALESCE(composite_score, 0) AS composite_score,
               COALESCE(shield_usdc, 0) AS shield_usdc,
               COALESCE(queue_ahead_usdc, 0) AS queue_ahead_usdc
        FROM scanner_candidates
        ORDER BY market_id, scanned_at DESC
      `),
    ]);

    // ── Live Polymarket calls — all fired in one parallel batch ───
    //
    // `activityResult` is used as the single source of truth for P&L —
    // both the per-market cards and the hero "24h PnL" tile derive from
    // this same activity feed via `computeCashflowPnl`. It degrades to
    // `[]` on error so a flaky data-api doesn't break the page.
    const botAddress = creds ? (creds.proxyAddress ?? creds.address) : null;
    const [ordersResult, earningsResult, totalEarningsResult, liveBooks, marketTradesResults, activityResult] = await Promise.all([
      creds ? fetchOpenOrders(clobUrl, creds) : Promise.resolve({ orders: [], error: null }),
      creds ? fetchWalletEarnings(clobUrl, creds) : Promise.resolve({ earnings: [], error: null }),
      creds ? fetchTotalEarnings(creds) : Promise.resolve({ total: 0, error: null }),
      Promise.all(
        configs.map((c) =>
          fetchLiveBook(clobUrl, c.yesTokenId).then((book) => ({ marketId: c.marketId, book })),
        ),
      ),
      Promise.all(
        configs.map((c) =>
          fetchMarketTrades(c.marketId).then((trades) => ({ marketId: c.marketId, trades })),
        ),
      ),
      botAddress !== null
        ? fetchAllActivity(botAddress).catch((err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            return { _error: message } as const;
          })
        : Promise.resolve([] as const),
    ]);

    // Normalize activity into { items, error } so the rest of the handler
    // always sees a trade list.
    const activityItems = Array.isArray(activityResult) ? activityResult : [];
    const activityError =
      !Array.isArray(activityResult) && "_error" in activityResult
        ? activityResult._error
        : null;
    const { totalPnl: activityTotalPnl, perMarket: pnlByMarket } = computeCashflowPnl(
      tradesFromActivity(activityItems),
    );

    const openOrders = ordersResult.orders;
    const walletEarnings = earningsResult.earnings;
    const liveApiErrors: string[] = [
      ...(ordersResult.error ? [`orders: ${ordersResult.error}`] : []),
      ...(earningsResult.error ? [`earnings: ${earningsResult.error}`] : []),
      ...(totalEarningsResult.error ? [`totalEarnings: ${totalEarningsResult.error}`] : []),
      ...(activityError !== null ? [`activity: ${activityError}`] : []),
    ];
    const liveBooksMap = new Map(liveBooks.map((r) => [r.marketId, r.book]));
    const marketTradesMap = new Map(marketTradesResults.map((r) => [r.marketId, r.trades]));

    // ── Build lookup maps ─────────────────────────────────────────
    const stateMap = new Map(states.map((s) => [s.marketId, s]));

    // Latest scanner metrics per market, sourced from scanner_candidates.
    const volumeMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.volume_24h)]));
    const bidVol24hMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.bid_vol_24h)]));
    const fillRiskMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.fill_risk)]));
    const marketShareFactorMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.market_share_factor)]));
    const expectedDailyRewardMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.expected_daily_reward)]));
    const expectedFillsPerDayMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.expected_fills_per_day)]));
    const dumpCostPerDayMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.dump_cost_per_day)]));
    const feeCostPerDayMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.fee_cost_per_day)]));
    const compositeScoreMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.composite_score)]));
    // shieldUsdc is written by the bot using its actual depthShieldMultiplier/depthShieldMinUsdc config.
    // Reading it from DB avoids the dashboard having to replicate the formula with potentially wrong defaults.
    const shieldUsdcMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.shield_usdc)]));
    const queueAheadUsdcMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.queue_ahead_usdc)]));

    const walletEarningsMap = new Map(walletEarnings.map((e) => [e.conditionId, e]));

    const fillCountMap = new Map(
      fillCountRows.map((r) => [r.market_id, Number(r.fill_count)]),
    );

    const dumpMap = new Map(
      dumpCostRows.map((r) => [
        r.market_id,
        { dumpCount: Number(r.dump_count), totalDumpCost: Number(r.total_dump_cost) },
      ]),
    );

    // Latest spread + history per market
    const latestSpreadMap = new Map<
      string,
      { bidPrice: number; askPrice: number; totalSpread: number; spreadRatio: number; trigger: string; timestamp: string }
    >();
    const spreadHistoryMap = new Map<
      string,
      Array<{ time: string; spreadRatio: number; bidPrice: number; askPrice: number }>
    >();
    for (const sp of recentSpreads) {
      latestSpreadMap.set(sp.marketId, {
        bidPrice: Number(sp.bidPrice),
        askPrice: Number(sp.askPrice),
        totalSpread: Number(sp.totalSpread),
        spreadRatio: Number(sp.spreadRatio),
        trigger: sp.trigger,
        timestamp: sp.timestamp.toISOString(),
      });
      const hist = spreadHistoryMap.get(sp.marketId) ?? [];
      hist.push({
        time: sp.timestamp.toISOString(),
        spreadRatio: Number(sp.spreadRatio),
        bidPrice: Number(sp.bidPrice),
        askPrice: Number(sp.askPrice),
      });
      spreadHistoryMap.set(sp.marketId, hist);
    }

    // ── Build market rows ─────────────────────────────────────────
    const phasePriority: Record<string, number> = { ACTIVE: 0, ELIGIBLE: 1, DISABLED: 2 };

    const markets = configs.sort((a, b) => a.title.localeCompare(b.title)).map((c) => {
      const s = stateMap.get(c.marketId) ?? null;
      const spread = latestSpreadMap.get(c.marketId) ?? null;
      const spreadHistory = spreadHistoryMap.get(c.marketId) ?? [];
      const liveBook = liveBooksMap.get(c.marketId) ?? null;
      const fillCount = fillCountMap.get(c.marketId) ?? 0;
      const dump = dumpMap.get(c.marketId) ?? { dumpCount: 0, totalDumpCost: 0 };
      const walletEarning = walletEarningsMap.get(c.marketId) ?? null;
      const recentTrades = marketTradesMap.get(c.marketId) ?? [];

      const yesBalance = s ? Number(s.yesBalance) : 0;
      const noBalance = s ? Number(s.noBalance) : 0;
      const netExposure = yesBalance - noBalance;
      const positionUtilPct = c.maxPosition > 0 ? Math.abs(netExposure) / c.maxPosition : 0;

      const svRatio =
        spread !== null && Number(c.rewardsMaxSpread) > 0
          ? (spread.totalSpread / 2) / Number(c.rewardsMaxSpread)
          : null;

      // Our open orders for this market (YES and NO tokens)
      const marketOrders = openOrders.filter(
        (o) => o.tokenId === c.yesTokenId || o.tokenId === c.noTokenId,
      );

      // Derive bestBid/bestAsk from live book, fallback to last spread event
      const liveBestBid = liveBook?.bids[0]?.price ?? null;
      const liveBestAsk = liveBook?.asks[0]?.price ?? null;

      const volume24h = volumeMap.get(c.marketId) ?? 0;
      const bidVol24h = bidVol24hMap.get(c.marketId) ?? 0;
      const fillRisk = fillRiskMap.get(c.marketId) ?? 0;
      const scannerShareFactor = marketShareFactorMap.get(c.marketId) ?? 0;
      const shieldUsdc = shieldUsdcMap.get(c.marketId) ?? 0;
      const queueAheadUsdc = queueAheadUsdcMap.get(c.marketId) ?? 0;
      const expectedDailyReward = expectedDailyRewardMap.get(c.marketId) ?? 0;
      const expectedFillsPerDay = expectedFillsPerDayMap.get(c.marketId) ?? 0;
      const dumpCostPerDay = dumpCostPerDayMap.get(c.marketId) ?? 0;
      const feeCostPerDay = feeCostPerDayMap.get(c.marketId) ?? 0;
      const compositeScore = compositeScoreMap.get(c.marketId) ?? 0;

      // Real-time share: uses actual open orders + live book (both sides).
      // More accurate than the scanner estimate because it knows our exact
      // orders and covers YES asks (from NO bids) in addition to YES bids.
      const realtimeShareFactor = computeRealtimeShareFactor(
        liveBook,
        marketOrders,
        c.yesTokenId,
        c.noTokenId,
        Number(c.rewardsMaxSpread) / 100, // convert % → price units
      );

      // Priority for pool share:
      //   1. Real-time computed (exact numerator, approx denominator) — only when orders are live
      //   2. Polymarket's own earningPercentage — exact but updates once per rewards period
      //   3. Scanner estimate — stale book snapshot, bid-side only
      const earningPctFactor = walletEarning ? walletEarning.earningPercentage / 100 : 0;
      const marketShareFactor =
        realtimeShareFactor > 0 ? realtimeShareFactor :
        earningPctFactor > 0    ? earningPctFactor    :
        scannerShareFactor;

      return {
        config: {
          marketId: c.marketId,
          title: c.title,
          status: c.status,
          ratePerDay: Number(c.ratePerDay),
          competitiveness: Number(c.competitiveness),
          rewardScore: Number(c.rewardScore),
          maxPosition: c.maxPosition,
          rewardsMaxSpread: Number(c.rewardsMaxSpread),
          eventStartTime: c.eventStartTime,
          negRisk: c.negRisk,
          minOrderSize: Number(c.minOrderSize),
          yesTokenId: c.yesTokenId,
          noTokenId: c.noTokenId,
          volume24h,
          bidVol24h,
          /** Real-time share from actual orders + live book. Falls back to scanner estimate. */
          marketShareFactor,
          /** Raw scanner estimate (stale, bid-side only). Kept for debug context. */
          scannerShareFactor,
        },
        state: s
          ? {
              midpoint: Number(s.midpoint),
              yesBalance,
              noBalance,
              netExposure,
              positionUtilPct,
              // P&L is the cashflow (SELLs − BUYs) for this market from the
              // wallet's activity feed — the single source of truth for P&L.
              // The DB's realizedPnl/unrealizedPnl fields were derived only
              // from dump spread cost and missed the BUY cost basis, which
              // produced the +$3k / −$2k dashboard drift.
              pnl: pnlByMarket[c.marketId] ?? 0,
              tripped: s.tripped,
              reason: s.reason,
              updatedAt: s.updatedAt.toISOString(),
            }
          : null,
        earnings: walletEarning
          ? {
              rewardsUsdc: walletEarning.earningsUsdc.toString(),
              ratePerDay: walletEarning.ratePerDay.toString(),
              earningPercentage: walletEarning.earningPercentage.toString(),
            }
          : null,
        spread,
        svRatio,
        spreadHistory,
        liveBook,
        openOrders: marketOrders,
        fillCount,
        dumpCount: dump.dumpCount,
        totalDumpCost: dump.totalDumpCost,
        recentTrades,
        shieldUsdc,
        queueAheadUsdc,
        fillRisk,
        expectedDailyReward,
        expectedFillsPerDay,
        dumpCostPerDay,
        feeCostPerDay,
        compositeScore,
        // Legacy best bid/ask derived from live book or spread event
        book:
          liveBestBid !== null && liveBestAsk !== null
            ? { bestBid: liveBestBid, bestAsk: liveBestAsk }
            : null,
      };
    });

    markets.sort((a, b) => {
      const pa = phasePriority[a.config.status ?? ""] ?? 5;
      const pb = phasePriority[b.config.status ?? ""] ?? 5;
      if (pa !== pb) return pa - pb;
      return (b.config.rewardScore ?? 0) - (a.config.rewardScore ?? 0);
    });

    // ── Totals ────────────────────────────────────────────────────
    // Hero P&L tile is pure cashflow across all activity — same definition
    // as the per-market cards, so totals equal the sum of the cards.
    const totalPnl = activityTotalPnl;
    // Use the dedicated totalEarnings endpoint for the hero banner —
    // it covers ALL markets today, not just ones with current open orders.
    // Fall back to summing per-market if the total endpoint failed.
    const perMarketSum = walletEarnings.reduce((sum, e) => sum + e.earningsUsdc, 0);
    const totalEpochRewards = totalEarningsResult.total > 0 ? totalEarningsResult.total : perMarketSum;
    const totalFills = Number(totalFillRow[0]?.total ?? 0);
    const totalSpreadCost = Number(totalSpreadCostRow[0]?.total ?? 0);

    const recentFillTrips = recentFillTrippedRows.map((r) => ({
      marketId: r.marketId,
      title: r.title,
      trippedAt: r.trippedAt.toISOString(),
    }));

    const hasLiveData = creds !== null;

    return NextResponse.json({
      tradingMode: (process.env.TRADING_MODE ?? "paper") as "paper" | "live",
      hasLiveData,
      liveApiErrors,
      markets,
      totals: {
        totalPnl,
        // Daily P&L uses the same cashflow basis as totalPnl.
        dailyPnl: totalPnl,
        totalEpochRewards,
        totalFills,
        totalSpreadCost,
        activeMarkets: configs.length,
      },
      recentFillTrips,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[/api/cockpit] Error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
