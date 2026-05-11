export const dynamic = "force-dynamic";

import { createHmac } from "crypto";
import { getDb } from "@/lib/db";
import { getPolyCredentials, type PolyCredentials } from "@/lib/env";
import {
  marketConfigs,
  marketRuntimeState,
  lpSpreadEvents,
  botConfig,
} from "@polymarket/db";
import { desc, eq, not, gte, sql } from "drizzle-orm";

// Default passive-unwind FAK buffer used when bot_config has no row / null value.
// Matches the bot's hardcoded fallback `unwind.preEventFakThresholdHours` in
// packages/bot/src/config.ts (4h). NOT to be confused with the scanner's
// `skipMarketsStartingWithinHours` (8h) — those were unified in early dev and
// split apart in task #136 so the unwind FAK trigger can be tuned independently
// of the scanner's skip-quoting window.
const DEFAULT_PRE_EVENT_FAK_BUFFER_MS = 4 * 60 * 60 * 1_000; // 4 hours — bot default.

// Fallback elapsed timeout used by the unwind engine when a market has NO
// `event_start_time` to anchor the pre-event FAK buffer to. Mirror of
// `unwind.fallbackAbsoluteTimeoutMs` in packages/bot/src/config.ts (24h).
//
// NOT configurable from bot_config today — the bot pulls it straight from
// config.ts. The cockpit countdown used to mistakenly substitute
// `preEventFakBufferMs` (2–4h) when eventStartTime was null, producing a
// wildly-wrong "FAK in 30m" display while the bot was actually waiting
// the full 24h. Mirroring the bot's constant here keeps the two views
// agreeing by construction; if the bot ever moves this knob into
// bot_config we'll plumb the column through. Until then, a stale clone
// is the right tradeoff — accurate display matters more than runtime
// flexibility for an emergency knob nobody touches.
const DEFAULT_FALLBACK_ABSOLUTE_TIMEOUT_MS = 24 * 60 * 60 * 1_000; // 24 hours — bot default.

// Default dump slippage gate used when bot_config has no row — matches the
// hardcoded fallback in packages/bot/src/domain/config.ts. Used by the cockpit
// UI to show the Phase-2 FAK gate floor when a card is past timeout.
const DEFAULT_STOP_LOSS_THRESHOLD = 0.03;

// Dust filter for unwinding cards.
//
// The cockpit hides cards for positions whose residual is genuinely
// unsellable on the exchange — i.e. the bot literally cannot post a
// SELL for what's left. This is NOT a dollar-value threshold; it's the
// same predicate the bot's reducer uses to drop a position from
// `openPositions` (`floorDumpSize(remaining, tickSize) <= 0`).
//
// Why a grid-zero check is the right answer:
//
//   • Polymarket CLOB v2 enforces strict amount precision on signed
//     orders. SELL maker_amount (size in tokens) caps at 2 decimals;
//     SELL taker_amount (price × size in USDC) caps at 4 decimals.
//     For tickSize 0.001 markets (3-decimal price), size therefore caps
//     at 1 decimal — meaning the smallest SELL the bot can ever post is
//     0.1 tokens. Any residual < 0.1 is structurally unsellable on a
//     0.001-tick market; for 0.01-tick markets the floor is 0.01.
//
//   • The Khamenei 2026 Iran market exposed this: a 1173-token position
//     was drained across 8 FAK fills, and because each FAK was
//     pre-floored to the 0.1-token grid, the final fill of 746.6 (out
//     of 746.618719 actually held) left 0.018719 tokens — below the
//     0.1 grid, so the bot's reducer correctly drops it from
//     `openPositions`. Polymarket's UI also rounds positions worth
//     <~$0.01 to display as zero, which is why the operator saw "no
//     open position" on Polymarket while the cockpit was still
//     surfacing an unwind card.
//
// Earlier this filter was an arbitrary `0.01 tokens OR $0.50 USDC`
// dual gate. The dollar leg was operator-judgmental — "below $0.50 I
// don't care" — but the question the cockpit actually needs to answer
// is "is there anything the bot could still do on this position?",
// not "would the operator find this dollar amount worth their
// attention?". The grid-zero check answers the first question
// directly and falls out of the exchange's own rules, no magic
// numbers.
//
// Implementation: `floorDumpSizeAtGrid` lives in `@/lib/grid` — a
// 4-line mirror of `floorDumpSize` from packages/bot/src/pure/dump.ts.
// The dashboard doesn't depend on @polymarket/bot, so we keep a copy
// rather than reach across packages. The exchange's precision rules
// are stable; if they ever change, both sides must update together.

// Recent-dump rows attached to each unwinding card are intentionally
// uncapped — long-running unwinds (e.g. a stop-loss tripped on a thin
// negRisk market with 30+ partial fills) need the full ledger so the
// operator can audit each fill against on-chain receipts. The query
// below is already constrained to FILL_TRIPPED markets via the JOIN,
// so the row count scales with active unwinds, not with the total
// lifetime dump-event volume.

/**
 * Defensive timestamp coercion used by every JSON serialisation site in
 * this route. Drizzle's typed `select()` API returns timestamp columns
 * as `Date`, but raw `db.execute<{...}>(sql\`...\`)` does NOT — the
 * Postgres driver hands back ISO-format strings, and the `<{...}>`
 * type parameter is purely a TypeScript hint, not a runtime cast. Most
 * raw queries here have a `timestamp: Date` annotation that lies; this
 * helper survives both shapes (and `null`, just in case).
 *
 * Manifested as `a.timestamp.toISOString is not a function` taking the
 * /api/cockpit response down to 500 the moment a fresh dump landed in
 * the DB. The first row of `recentDumpRows` was a string; before the
 * dump the loop never iterated and the bug was invisible.
 */
function toIsoString(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") {
    const d = new Date(v);
    return isNaN(d.getTime()) ? v : d.toISOString();
  }
  if (typeof v === "number") return new Date(v).toISOString();
  return String(v);
}
import { NextResponse } from "next/server";
import { midnightUtcSeconds } from "@/lib/activity-pnl";
import { fetchUserPnl } from "@/lib/user-pnl";
import { floorDumpSizeAtGrid } from "@/lib/grid";

/**
 * GET /api/cockpit
 *
 * Hybrid approach:
 *   - Live Polymarket API calls for: order book depth, our open orders, wallet earnings
 *   - DB for: runtime state (P&L), fill/dump counts, spread history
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
     * Direct CLOB endpoints (e.g. /data/orders) still expect this header.
     */
    signatureTypeOverride?: number;
    /**
     * Omit POLY_SIGNATURE_TYPE from the returned headers entirely. Required
     * for CLOB v2's proxied rewards endpoints (polymarket.com/api/rewards/...) —
     * the v2 proxy reads wallet type from the `walletMode=safe` query param
     * and rejects requests whose l2Headers JSON includes POLY_SIGNATURE_TYPE
     * (returns 503 with an empty body, no informative error message). The UI's
     * own captured requests likewise omit this field.
     */
    omitSignatureType?: boolean;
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

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    POLY_ADDRESS: opts.addressOverride ?? creds.address,
    POLY_SIGNATURE: signature,
    POLY_TIMESTAMP: timestamp.toString(),
    POLY_API_KEY: creds.apiKey,
    POLY_PASSPHRASE: creds.apiPassphrase,
  };
  if (opts.omitSignatureType !== true) {
    headers.POLY_SIGNATURE_TYPE = String(opts.signatureTypeOverride ?? creds.signatureType);
  }
  return headers;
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
      // ── per-market breakdown ────────────────────────────────────────
      // Endpoint: polymarket.com/api/rewards/markets → CLOB /rewards/user/markets
      // CLOB v2 requires walletMode=safe (replaces the old authenticationType=eoa).
      // Everything else the UI sends (orderBy/position/tagSlug/sponsored/etc.) is
      // a default the proxy fills in — omitting them works. We keep
      // onlyOpenOrders=true so the proxy returns just the markets we have active
      // orders on; UI default is false but we don't need the rest for the cockpit.
      const marketsPath = `/rewards/user/markets`;
      const marketsUrl =
        `https://polymarket.com/api/rewards/markets` +
        `?requestPath=${encodeURIComponent(marketsPath)}` +
        `&makerAddress=${makerAddress}` +
        `&walletMode=safe` +
        `&onlyOpenOrders=true`;

      const marketsHeaders = buildL2Headers(creds, "GET", marketsPath, undefined, {
        omitSignatureType: true,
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

      const _hasMore = page.next_cursor !== "LTE=" && page.next_cursor !== "";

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

      // Same auth rule as markets endpoint: omit POLY_SIGNATURE_TYPE entirely;
      // v2 reads wallet type from walletMode=safe and 503s when it's present.
      const l2Headers = buildL2Headers(creds, "GET", requestPath, undefined, {
        omitSignatureType: true,
      });

      // proxy= param (not makerAddress=) is what the totalEarnings endpoint uses.
      // After CLOB v2 the proxy expects walletMode=safe in place of the old
      // authenticationType=eoa flag, and no longer accepts sponsored=true on
      // this endpoint (the UI doesn't send it either).
      const url =
        `https://polymarket.com/api/rewards/totalEarnings` +
        `?requestPath=${encodeURIComponent(requestPath)}` +
        `&date=${date}` +
        `&proxy=${makerAddress}` +
        `&walletMode=safe` +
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
    //
    // We now INCLUDE FILL_TRIPPED markets in the main configs pull so
    // unwinding markets participate in the same live-book / open-orders
    // pipeline as quoting markets. They're partitioned into a separate
    // `unwindingMarkets` array downstream.
    const [
      configs,
      states,
      recentSpreads,
      fillCountRows,
      dumpCostRows,
      totalFillRow,
      totalSpreadCostRow,
      latestVolumeRows,
      openedAggRows,
      dumpedAggRows,
      recentDumpRows,
      passivePostedAtRows,
      botCfgRows,
    ] = await Promise.all([
      db
        .select()
        .from(marketConfigs)
        .where(not(eq(marketConfigs.status, "DISABLED")))
        .orderBy(desc(marketConfigs.rewardScore)),

      db.select().from(marketRuntimeState),

      db
        .select()
        .from(lpSpreadEvents)
        .where(gte(lpSpreadEvents.timestamp, twentyFourHoursAgo))
        .orderBy(lpSpreadEvents.timestamp),

      db.execute<{ market_id: string; fill_count: string }>(sql`
        SELECT market_id, COUNT(*)::int AS fill_count
        FROM order_executions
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
        SELECT COUNT(*)::int AS total FROM order_executions
      `),

      db.execute<{ total: string }>(sql`
        SELECT COALESCE(SUM(spread_cost::numeric), 0) AS total FROM lp_dump_completed_events
      `),

      // Latest scanner-derived metrics per market (most recent scan wins).
      db.execute<{
        market_id: string;
        volume_24h: string;
        bid_vol_24h: string;
        ask_vol_24h: string;
        fill_risk: string;
        market_share_factor: string;
        expected_daily_reward: string;
        expected_fills_per_day: string;
        dump_cost_per_day: string;
        fee_cost_per_day: string;
        composite_score: string;
        shield_usdc: string;
        shield_usdc_no: string;
        queue_ahead_usdc: string;
        no_queue_ahead_usdc: string;
      }>(sql`
        SELECT DISTINCT ON (market_id) market_id, volume_24h,
               COALESCE(bid_vol_24h, 0) AS bid_vol_24h,
               COALESCE(ask_vol_24h, 0) AS ask_vol_24h,
               fill_risk,
               COALESCE(market_share_factor, 0) AS market_share_factor,
               COALESCE(expected_daily_reward, 0) AS expected_daily_reward,
               COALESCE(expected_fills_per_day, 0) AS expected_fills_per_day,
               COALESCE(dump_cost_per_day, 0) AS dump_cost_per_day,
               COALESCE(fee_cost_per_day, 0) AS fee_cost_per_day,
               COALESCE(composite_score, 0) AS composite_score,
               COALESCE(shield_usdc, 0) AS shield_usdc,
               COALESCE(shield_usdc_no, 0) AS shield_usdc_no,
               COALESCE(queue_ahead_usdc, 0) AS queue_ahead_usdc,
               COALESCE(no_queue_ahead_usdc, 0) AS no_queue_ahead_usdc
        FROM scanner_candidates
        ORDER BY market_id, scanned_at DESC
      `),

      // ── Unwind-specific queries ───────────────────────────────
      // Net open position per tokenId, rebuilt from events
      // (bot state is in-memory only).
      //
      // Note on timestamp types: postgres.js decodes plain timestamptz
      // columns into Date, but aggregate expressions like MIN(timestamp)
      // have historically been returned as strings in production. Typing
      // as `Date | string` here forces every callsite through the
      // normaliser (toIsoString below) rather than calling `.toISOString()`
      // unguarded — a real bug we hit when the first position_opened row
      // landed and crashed the whole /api/cockpit response with 500.
      db.execute<{
        token_id: string;
        market_id: string;
        total_opened: string;
        weighted_notional: string;
        tick_size: string;
        first_filled_at: Date | string;
        last_filled_at: Date | string;
      }>(sql`
        SELECT token_id,
               market_id,
               SUM(size::numeric)                  AS total_opened,
               SUM(size::numeric * price::numeric) AS weighted_notional,
               -- tick_size is per-token and never changes mid-position;
               -- MIN is just a SQL-aggregate scalar. Pulling it here
               -- lets the dust filter below mirror the bot reducer's
               -- exchange-grid check (floorDumpSize(remaining, tickSize)
               -- <= 0) without a second query.
               MIN(tick_size::numeric)             AS tick_size,
               MIN(timestamp)                      AS first_filled_at,
               MAX(timestamp)                      AS last_filled_at
        FROM position_opened_events
        GROUP BY token_id, market_id
      `),
      db.execute<{ token_id: string; total_dumped: string }>(sql`
        SELECT token_id, SUM(size::numeric) AS total_dumped
        FROM position_dumped_events
        GROUP BY token_id
      `),
      // All dump events per market, newest-first. Previously windowed
      // to the last 5 per market — that hid the bulk of the fill ledger
      // for stop-loss unwinds where 10+ partial fills are routine, and
      // there's no operational reason to truncate (the rendered tile is
      // bounded by FILL_TRIPPED markets in the cockpit, not by the
      // dump-event log size). Removed the ROW_NUMBER window in favour
      // of a flat ORDER BY.
      db.execute<{
        market_id: string;
        dump_price: string;
        size: string;
        spread_cost: string;
        transaction_hashes: string[] | null;
        // Raw `db.execute` does NOT cast timestamp columns to Date — the pg
        // driver returns them as strings. The `Date` annotation that lived
        // here previously was a lie that crashed the route on the first
        // dump (`a.timestamp.toISOString is not a function`). Use the
        // module-scoped `toIsoString` helper to coerce defensively.
        timestamp: Date | string;
      }>(sql`
        SELECT market_id, dump_price, size, spread_cost, transaction_hashes, timestamp
        FROM lp_dump_completed_events
        ORDER BY market_id, timestamp DESC
      `),
      // postedAt timestamp for each resting order id — displayed as a
      // cosmetic "posted Xh ago" subtext on the unwind card. The countdown
      // itself is based on firstFilledAt (from openedAggRows) to match the
      // bot's own escalation timer. 30-day window keeps the query cheap
      // while still covering long-lived passive ASKs.
      db.execute<{ order_id: string; timestamp: Date | string }>(sql`
        SELECT DISTINCT ON (order_id) order_id, timestamp
        FROM order_placed_events
        WHERE side = 'SELL'
          AND timestamp >= NOW() - INTERVAL '30 days'
        ORDER BY order_id, timestamp DESC
      `),
      // Latest bot_config row — surfaces the stop-loss threshold and the
      // unwind engine's pre-event FAK threshold so the cockpit countdown
      // matches the bot. Note: this is `preEventFakThresholdHours`, NOT
      // `skipMarketsStartingWithinHours` — the two knobs were unified in
      // early dev and split in task #136 so the unwind FAK trigger can be
      // tuned independently of the scanner's skip-quoting window.
      db
        .select({
          stopLossThreshold: botConfig.stopLossThreshold,
          preEventFakThresholdHours: botConfig.preEventFakThresholdHours,
          /**
           * Two terms feed the bot's shield computation:
           *   shield = max(vol24h × multiplier, minUsdc)
           * The dashboard surfaces both so it can label the shield badge
           * '(floor)' when the floor is binding (vol × multiplier < minUsdc)
           * and '(vol)' when the vol-scaled term takes over. Lets the
           * operator see at a glance which regime they're in for any
           * given market without doing the multiplication by hand.
           */
          depthShieldMultiplier: botConfig.depthShieldMultiplier,
          depthShieldMinUsdc: botConfig.depthShieldMinUsdc,
          // Top-level operating mode. Null on legacy rows that pre-date
          // the column — the bot's loader falls back to "normal" and so
          // does the cockpit (banner only renders for the unwind branch).
          operatingMode: botConfig.operatingMode,
        })
        .from(botConfig)
        .orderBy(desc(botConfig.createdAt))
        .limit(1),
    ]);

    // ── Live Polymarket calls — all fired in one parallel batch ───
    //
    // `pnlResult` is the headline 24h P&L tile, sourced from
    // Polymarket's user-pnl endpoint (cumulative series, we report
    // `last − first` over the 1d window — see `fetchUserPnl`). Replaces
    // a hand-rolled cashflow ledger that excluded any (conditionId,
    // asset) bucket whose BUY/SELL token sizes didn't match within an
    // epsilon — that suppressed realised proceeds for any position
    // ending in unsellable dust (Khamenei 2026 Iran market: residual
    // 0.018719 tokens = $762 of proceeds permanently hidden). The
    // helper is fail-soft, returning `pnlUsdc: 0, errored: true` on a
    // network blip so a flaky upstream doesn't break the page.
    const botAddress = creds ? (creds.proxyAddress ?? creds.address) : null;
    const [ordersResult, earningsResult, totalEarningsResult, liveBooks, marketTradesResults, pnlResult] = await Promise.all([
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
        ? fetchUserPnl(botAddress, "1d", "1h")
        : Promise.resolve({ pnlUsdc: 0, points: [], errored: false, errorMessage: null }),
    ]);

    const openOrders = ordersResult.orders;
    const walletEarnings = earningsResult.earnings;
    const liveApiErrors: string[] = [
      ...(ordersResult.error ? [`orders: ${ordersResult.error}`] : []),
      ...(earningsResult.error ? [`earnings: ${earningsResult.error}`] : []),
      ...(totalEarningsResult.error ? [`totalEarnings: ${totalEarningsResult.error}`] : []),
      ...(pnlResult.errored ? [`user-pnl: ${pnlResult.errorMessage ?? "unknown"}`] : []),
    ];
    const liveBooksMap = new Map(liveBooks.map((r) => [r.marketId, r.book]));
    const marketTradesMap = new Map(marketTradesResults.map((r) => [r.marketId, r.trades]));

    // ── Build lookup maps ─────────────────────────────────────────
    const stateMap = new Map(states.map((s) => [s.marketId, s]));

    // Latest scanner metrics per market, sourced from scanner_candidates.
    const volumeMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.volume_24h)]));
    const bidVol24hMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.bid_vol_24h)]));
    const askVol24hMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.ask_vol_24h)]));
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
    const shieldUsdcNoMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.shield_usdc_no)]));
    const noQueueAheadUsdcMap = new Map(latestVolumeRows.map((r) => [r.market_id, Number(r.no_queue_ahead_usdc)]));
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
      const ts = toIsoString(sp.timestamp);
      latestSpreadMap.set(sp.marketId, {
        bidPrice: Number(sp.bidPrice),
        askPrice: Number(sp.askPrice),
        totalSpread: Number(sp.totalSpread),
        spreadRatio: Number(sp.spreadRatio),
        trigger: sp.trigger,
        timestamp: ts,
      });
      const hist = spreadHistoryMap.get(sp.marketId) ?? [];
      hist.push({
        time: ts,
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
      const shieldUsdcNo = shieldUsdcNoMap.get(c.marketId) ?? 0;
      const queueAheadUsdc = queueAheadUsdcMap.get(c.marketId) ?? 0;
      const noQueueAheadUsdc = noQueueAheadUsdcMap.get(c.marketId) ?? 0;
      const askVol24h = askVol24hMap.get(c.marketId) ?? 0;
      // Detect which term of `max(vol × multiplier, minUsdc)` is binding
      // for each leg. Lets the cockpit annotate the shield badge with
      // '(floor)' vs '(vol)' so the operator can see whether market
      // activity has grown past the floor or whether the floor is what's
      // protecting them. Only meaningful when bot config is loaded.
      const cfgMultiplier = botCfgRows[0]?.depthShieldMultiplier !== undefined &&
        botCfgRows[0].depthShieldMultiplier !== null
        ? Number(botCfgRows[0].depthShieldMultiplier)
        : null;
      const cfgMinUsdc = botCfgRows[0]?.depthShieldMinUsdc !== undefined &&
        botCfgRows[0].depthShieldMinUsdc !== null
        ? Number(botCfgRows[0].depthShieldMinUsdc)
        : null;
      const shieldYesIsFloor = cfgMultiplier !== null && cfgMinUsdc !== null
        ? bidVol24h * cfgMultiplier < cfgMinUsdc
        : null;
      const shieldNoIsFloor = cfgMultiplier !== null && cfgMinUsdc !== null
        ? askVol24h * cfgMultiplier < cfgMinUsdc
        : null;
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
          eventSlug: c.eventSlug,
          /**
           * Human-readable outcome names — for binary markets these are
           * 'Yes'/'No'; for negRisk match markets they're the player or
           * team names ('Antoine Ghibaudo' / 'Andrej Nedic'). Persisted
           * by the bot at scanner time from the gamma feed; null on
           * legacy rows that pre-date the column.
           */
          outcomeYes: c.outcomeYes,
          outcomeNo: c.outcomeNo,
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
        /**
         * NO-leg shield + queue-ahead. Same semantics as YES-leg fields
         * but in NO-USDC space — sized off `askVol24h × multiplier` and
         * walked through the mirrored book at NO prices. Surfaced so the
         * cockpit can display each leg's protection independently.
         */
        shieldUsdcNo,
        queueAheadUsdc,
        noQueueAheadUsdc,
        /**
         * Per-leg flags: which term of `max(vol × multiplier, minUsdc)`
         * is the binding shield value. true = the floor is taking over
         * (low/no 24h volume); false = the vol-scaled term wins (the
         * market has enough activity that the floor is no longer the
         * limit). null when bot config isn't loaded yet. Lets the
         * cockpit show '🛡 y \$1k (floor)' vs '🛡 y \$4.2k (vol)' so the
         * operator can see at a glance which regime each leg is in.
         */
        shieldYesIsFloor,
        shieldNoIsFloor,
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

    // ── Unwind payload per FILL_TRIPPED market ───────────────────
    //
    // For each FILL_TRIPPED market with a non-flat position, attach:
    //   • openPosition       — size + weighted-avg entry price
    //   • passiveAsk         — our resting SELL (orderId, price, size, postedAt)
    //   • recentDumps        — last N lp_dump_completed rows (for tx links)
    //
    // Flat-position FILL_TRIPPED markets are dropped entirely — there's
    // nothing to monitor on them (position already wound down).
    const dumpedByToken = new Map<string, number>(
      dumpedAggRows.map((r) => [r.token_id, Number(r.total_dumped)]),
    );
    const openPositionByToken = new Map<
      string,
      { size: number; avgFillPrice: number; firstFilledAt: string }
    >();
    // `first_filled_at` comes from a `MIN(timestamp)` SQL aggregate.
    // postgres.js decodes plain timestamptz columns into `Date`, but
    // aggregate results (and values passed through older drivers) have
    // been observed as plain strings in production — the crash
    // `a.first_filled_at.toISOString is not a function` fires on the
    // first position_opened row in an otherwise-healthy DB, taking the
    // whole /api/cockpit response down to 500. We use the module-scoped
    // `toIsoString` helper everywhere; the inner duplicate that lived
    // here was hoisted out so all sites share one defensive code path.
    for (const r of openedAggRows) {
      const totalOpened = Number(r.total_opened);
      const totalDumped = dumpedByToken.get(r.token_id) ?? 0;
      const size = totalOpened - totalDumped;
      const avgFillPrice =
        totalOpened > 0 ? Number(r.weighted_notional) / totalOpened : 0;
      const tickSize = Number(r.tick_size);
      // Grid-zero dust check — mirrors the bot reducer's drop predicate
      // exactly. If `floorDumpSize(size, tickSize) <= 0`, the bot
      // physically cannot post a SELL for this residual: the size
      // rounds below the exchange's amount-precision grid (0.1 tokens
      // for tickSize 0.001 markets, 0.01 for the typical 0.01 tick).
      // The position is structurally unsellable, so there's nothing
      // for the cockpit to surface. The Khamenei 2026 Iran market
      // (negRisk binary, tickSize 0.001) is the prod reproducer:
      // 1173 YES drained across 8 FAK fills, each pre-floored to 0.1,
      // left a 0.018719-token residual that the bot's reducer
      // correctly drops from `openPositions` and the dashboard now
      // also drops from the unwinding section.
      if (floorDumpSizeAtGrid(size, tickSize) <= 0) continue;
      openPositionByToken.set(r.token_id, {
        size,
        avgFillPrice,
        firstFilledAt: toIsoString(r.first_filled_at),
      });
    }

    const postedAtByOrderId = new Map<string, string>(
      passivePostedAtRows.map((r) => [r.order_id, toIsoString(r.timestamp)]),
    );

    const recentDumpsByMarket = new Map<
      string,
      Array<{
        dumpPrice: number;
        size: number;
        spreadCost: number;
        transactionHashes: string[];
        timestamp: string;
      }>
    >();
    for (const r of recentDumpRows) {
      const list = recentDumpsByMarket.get(r.market_id) ?? [];
      list.push({
        dumpPrice: Number(r.dump_price),
        size: Number(r.size),
        spreadCost: Number(r.spread_cost),
        transactionHashes: r.transaction_hashes ?? [],
        timestamp: toIsoString(r.timestamp),
      });
      recentDumpsByMarket.set(r.market_id, list);
    }

    // Read the unwind engine's pre-event FAK threshold so the cockpit's
    // "Force-FAK in X" countdown matches the bot's actual trigger. Falls back
    // to the bot's hardcoded default (4h) when the column is null — same
    // semantics as the loader in packages/bot/src/core/config-loader.ts.
    const preEventFakHoursRaw = botCfgRows[0]?.preEventFakThresholdHours;
    const preEventFakBufferMs =
      preEventFakHoursRaw !== undefined && preEventFakHoursRaw !== null
        ? Number(preEventFakHoursRaw) * 60 * 60 * 1_000
        : DEFAULT_PRE_EVENT_FAK_BUFFER_MS;
    const stopLossThreshold =
      botCfgRows[0]?.stopLossThreshold !== undefined &&
      botCfgRows[0].stopLossThreshold !== null
        ? Number(botCfgRows[0].stopLossThreshold)
        : DEFAULT_STOP_LOSS_THRESHOLD;
    // Top-level operating mode. Null on legacy rows → fall back to "normal"
    // (matches the bot's config-loader). Defensive enum narrowing so any
    // garbage value that landed via direct SQL surfaces as "normal" (bot's
    // validateConfig would have failed at boot, so a cockpit fetch is the
    // wrong place to surface that as an error).
    const operatingModeRaw = botCfgRows[0]?.operatingMode ?? "normal";
    const operatingMode: "normal" | "unwind_only" =
      operatingModeRaw === "unwind_only" ? "unwind_only" : "normal";

    // Partition: unwinding (FILL_TRIPPED + open position) vs. quoting (the rest).
    // Flat-position FILL_TRIPPED markets are dropped from both lists.
    //
    // Two-sided quoting means a FILL_TRIPPED market's open position can sit
    // on EITHER yesTokenId (YES BUY filled) or noTokenId (NO BUY filled).
    // The unwind engine treats each position in its NATIVE token's book:
    // a NO position unwinds by SELL NO on the NO order book, where bids
    // are real NO buyers. Rendering this correctly in the cockpit requires:
    //   1. Looking up the position by both yesTokenId AND noTokenId.
    //   2. Fetching the live book for the position's actual token (the
    //      pre-fetched `row.liveBook` is always the YES book; for NO
    //      positions that's the WRONG book to compute panic / walked-avg).
    //   3. Filtering the bot's resting ASK by the position's tokenId.
    const quotingMarkets: typeof markets = [];
    const unwindingMarkets: Array<
      (typeof markets)[number] & {
        openPosition: {
          size: number;
          avgFillPrice: number;
          /** The native tokenId the position sits on — YES or NO. */
          tokenId: string;
          /** Human-readable side for the UI label. */
          side: "YES" | "NO";
          /**
           * ISO timestamp of the FIRST position:opened event for this token.
           * The bot's escalation timer is `now − firstFilledAt ≥ timeoutMs`,
           * NOT `now − postedAt` — the dashboard must use the same basis or
           * the countdown resets every time the passive ASK gets reposted.
           */
          firstFilledAt: string;
        };
        passiveAsk: {
          orderId: string;
          price: number;
          size: number;
          postedAt: string | null;
        } | null;
        recentDumps: Array<{
          dumpPrice: number;
          size: number;
          spreadCost: number;
          transactionHashes: string[];
          timestamp: string;
        }>;
      }
    > = [];

    // Which FILL_TRIPPED markets have their position on the NO side? For
    // those we need an EXTRA book fetch — `liveBooks` already has the YES
    // book (line ~805), but NO-position stop-loss math needs the NO book.
    const unwindTargetByMarket = new Map<string, { tokenId: string; side: "YES" | "NO" }>();
    for (const row of markets) {
      if (row.config.status !== "FILL_TRIPPED") continue;
      const yesPos = openPositionByToken.get(row.config.yesTokenId);
      const noPos = openPositionByToken.get(row.config.noTokenId);
      // In practice only one side is ever open per market, but if both
      // somehow exist (e.g. a historical data anomaly), prefer YES for
      // backward compatibility. The engine loops openPositions and handles
      // each independently, so no data is lost even if this picks "wrong".
      if (yesPos !== undefined) {
        unwindTargetByMarket.set(row.config.marketId, { tokenId: row.config.yesTokenId, side: "YES" });
      } else if (noPos !== undefined) {
        unwindTargetByMarket.set(row.config.marketId, { tokenId: row.config.noTokenId, side: "NO" });
      }
    }

    // Batch-fetch NO books only for markets that actually need them.
    const noBooksNeeded = markets
      .filter((r) => {
        const t = unwindTargetByMarket.get(r.config.marketId);
        return t !== undefined && t.side === "NO";
      })
      .map((r) => r.config.marketId);
    const noBookByMarket = new Map<string, LiveBook | null>();
    if (noBooksNeeded.length > 0) {
      const noBookResults = await Promise.all(
        noBooksNeeded.map(async (marketId) => {
          const cfg = markets.find((r) => r.config.marketId === marketId)!;
          const book = await fetchLiveBook(clobUrl, cfg.config.noTokenId);
          return { marketId, book };
        }),
      );
      for (const { marketId, book } of noBookResults) {
        noBookByMarket.set(marketId, book);
      }
    }

    for (const row of markets) {
      if (row.config.status !== "FILL_TRIPPED") {
        quotingMarkets.push(row);
        continue;
      }
      const target = unwindTargetByMarket.get(row.config.marketId);
      if (target === undefined) {
        // Position already flat on both sides — drop entirely.
        continue;
      }
      const openPos = openPositionByToken.get(target.tokenId);
      if (openPos === undefined) continue; // Defensive: should be unreachable.

      // Swap liveBook for the native book when the position is on NO.
      // With the native book in place, all downstream UI math (PnL @ mid,
      // walked FAK avg, stop-loss comparison) operates in the NO orderbook
      // just like the bot's engine.
      const liveBook = target.side === "NO" ? (noBookByMarket.get(row.config.marketId) ?? null) : row.liveBook;

      // Filter our resting passive ASK by the position's NATIVE tokenId —
      // a NO position's SELL sits on noTokenId, not yesTokenId. In practice
      // the unwind engine keeps at most one passive ASK per token; take
      // the largest-size if there's transient drift during a repost.
      const sells = row.openOrders.filter(
        (o) => o.tokenId === target.tokenId && o.side === "SELL",
      );
      const resting = sells.sort((a, b) => b.sizeRemaining - a.sizeRemaining)[0];
      const passiveAsk = resting
        ? {
            orderId: resting.id,
            price: resting.price,
            size: resting.sizeRemaining,
            postedAt: postedAtByOrderId.get(resting.id) ?? null,
          }
        : null;

      unwindingMarkets.push({
        ...row,
        liveBook,
        openPosition: {
          size: openPos.size,
          avgFillPrice: openPos.avgFillPrice,
          tokenId: target.tokenId,
          side: target.side,
          firstFilledAt: openPos.firstFilledAt,
        },
        passiveAsk,
        recentDumps: recentDumpsByMarket.get(row.config.marketId) ?? [],
      });
    }

    // Unwinding cards sorted by most-urgent-first: oldest firstFilledAt at
    // the top (smallest time remaining before Phase-2 FAK). This mirrors the
    // bot's actual escalation clock — postedAt of the current passive ASK
    // resets every repost and would misrepresent urgency.
    unwindingMarkets.sort((a, b) => {
      const ta = new Date(a.openPosition.firstFilledAt).getTime();
      const tb = new Date(b.openPosition.firstFilledAt).getTime();
      return ta - tb;
    });

    // ── Totals ────────────────────────────────────────────────────
    // Hero P&L tile sources the 24h delta from Polymarket's user-pnl
    // endpoint (see `pnlResult` plumbing above). Mark-to-market on open
    // positions is included server-side, so partial-fill dust no longer
    // suppresses realised proceeds the way the in-house cashflow ledger
    // did.
    const totalPnl = pnlResult.pnlUsdc;
    // Use the dedicated totalEarnings endpoint for the hero banner —
    // it covers ALL markets today, not just ones with current open orders.
    // Fall back to summing per-market if the total endpoint failed.
    const perMarketSum = walletEarnings.reduce((sum, e) => sum + e.earningsUsdc, 0);
    const totalEpochRewards = totalEarningsResult.total > 0 ? totalEarningsResult.total : perMarketSum;
    const totalFills = Number(totalFillRow[0]?.total ?? 0);
    const totalSpreadCost = Number(totalSpreadCostRow[0]?.total ?? 0);

    const hasLiveData = creds !== null;

    return NextResponse.json({
      tradingMode: (process.env.TRADING_MODE ?? "paper") as "paper" | "live",
      hasLiveData,
      liveApiErrors,
      markets: quotingMarkets,
      unwindingMarkets,
      preEventFakBufferMs,
      // Fallback timer surfaced for the unwind-card countdown when the
      // market has no eventStartTime — see DEFAULT_FALLBACK_ABSOLUTE_TIMEOUT_MS.
      fallbackAbsoluteTimeoutMs: DEFAULT_FALLBACK_ABSOLUTE_TIMEOUT_MS,
      stopLossThreshold,
      // Drives the unwind-only banner at the top of the cockpit — in
      // unwind-only mode the quoting engines aren't started so the
      // Quoting section is intentionally empty.
      operatingMode,
      totals: {
        totalPnl,
        // Daily P&L uses the same cashflow basis as totalPnl.
        dailyPnl: totalPnl,
        totalEpochRewards,
        totalFills,
        totalSpreadCost,
        activeMarkets: quotingMarkets.length,
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[/api/cockpit] Error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
