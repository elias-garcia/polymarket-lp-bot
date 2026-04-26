/**
 * Cashflow-only P&L from Polymarket activity records.
 *
 * The dashboard P&L must always be derived from the wallet's actual trade
 * history (data-api `/activity`), not from the bot's DB. The DB-stored
 * `realizedPnl` was based on dump spread cost only and missed the BUY-side
 * cost basis entirely, which led to a +$3k headline figure when the wallet
 * was actually down ~$2k.
 *
 * Formula (per closed (conditionId, asset) bucket, then summed):
 *   pnl = Σ SELL.usdcSize  −  Σ BUY.usdcSize
 *
 * "Closed" means the bucket's BUY token size equals its SELL token size
 * (within an epsilon). Buckets with open inventory are EXCLUDED — counting
 * a partial sell against the full BUY cost would overstate losses today
 * and overstate gains tomorrow when the rest of the position dumps.
 *
 * Open inventory is intentionally NOT marked-to-market here. Tokens the bot
 * still holds simply don't appear in the headline P&L until the position
 * round-trips. This matches the actual realized USDC movement and is the
 * same number a user would compute by hand from Polymarket's UI.
 */

export type RawTradeActivity = Readonly<{
  /** "BUY" or "SELL" — case-sensitive as returned by the activity endpoint. */
  side: string;
  /** USDC notional for this fill (price × size, no fees). */
  usdcSize: number;
  /** Token count for this fill (positive). Used for round-trip detection. */
  size: number;
  /** Outcome token id (uint256 as decimal string). Distinguishes YES vs NO. */
  asset: string;
  /** Polymarket marketId (conditionId). Used to bucket per-market P&L. */
  conditionId: string;
}>;

/**
 * A fully-typed activity item as returned by data-api `/activity`.
 * Includes reward/rebate entries plus trades; used by the shared
 * `fetchAllActivity` / `fetch24hActivity` helpers below.
 */
export type RawActivity = Readonly<{
  type: string;
  side: string;
  usdcSize: number;
  /** Token count. Zero for non-trade rows (REWARD, MAKER_REBATE). */
  size: number;
  /** Outcome tokenId. Empty string for non-trade rows. */
  asset: string;
  timestamp: number;
  transactionHash: string;
  conditionId: string;
}>;

export type CashflowPnlResult = Readonly<{
  /** Sum of per-market P&L. */
  totalPnl: number;
  /** Per-market P&L keyed by conditionId. Includes only markets with trades. */
  perMarket: Record<string, number>;
}>;

/**
 * Bucket trades by (conditionId, asset), sum SELL proceeds and subtract BUY
 * costs, and return per-market and total — but ONLY for buckets where the
 * position has been fully round-tripped (BUY size ≈ SELL size).
 *
 * Why per-(conditionId, asset)? A single market has two outcome tokens
 * (YES and NO). The bot may close out one side while still holding the
 * other; counting a closed YES round-trip in the same conditionId where
 * NO is still open is correct — the YES cashflow is realized — and is
 * cleanly handled by tokenId-level bucketing.
 *
 * Why "closed only"?
 *
 *   Partial sell (BUY 800 then SELL 200, still hold 600): counting the
 *     full BUY cost against just $200-worth of proceeds would show a
 *     phantom $230 loss that disappears later when the rest dumps.
 *
 *   BUY-only  (fill with no dump yet): position still open — no realized
 *     P&L yet.
 *
 *   SELL-only (dump whose buy fell outside the window): cost basis is
 *     missing, so counting just the proceeds would show phantom profit.
 *
 * All three are excluded by the same rule: |buySize − sellSize| > epsilon.
 *
 * Trades with empty conditionId or asset are bucketed under "unknown" so
 * they're still reflected when round-tripped — silently dropping them
 * would hide money movement from the operator.
 */
export function computeCashflowPnl(
  trades: ReadonlyArray<RawTradeActivity>,
): CashflowPnlResult {
  // Per (conditionId, asset) bucket, accumulate token sizes and signed cashflow.
  type Bucket = Readonly<{
    conditionId: string;
    /** Mutable accumulators — reassigned in place to keep the shape simple. */
  }> & { buySize: number; sellSize: number; cashflow: number };
  const buckets = new Map<string, Bucket>(); // key = `${conditionId}|${asset}`

  for (const t of trades) {
    if (!Number.isFinite(t.usdcSize) || t.usdcSize === 0) continue;
    if (!Number.isFinite(t.size) || t.size === 0) continue;
    const cond = t.conditionId !== "" ? t.conditionId : "unknown";
    const asset = t.asset !== "" ? t.asset : "unknown";
    const key = `${cond}|${asset}`;
    const b = buckets.get(key) ?? { conditionId: cond, buySize: 0, sellSize: 0, cashflow: 0 };
    if (t.side === "BUY") {
      b.buySize += t.size;
      b.cashflow -= t.usdcSize;
    } else if (t.side === "SELL") {
      b.sellSize += t.size;
      b.cashflow += t.usdcSize;
    } else {
      continue; // unknown side — ignore
    }
    buckets.set(key, b);
  }

  // Epsilon for "closed". Polymarket sizes are token counts (not USDC) and
  // can carry sub-cent dust from price/size rounding at the matcher. 0.01
  // tokens = 1¢ worth at price 1.00 — well below any minOrderSize.
  const CLOSED_EPSILON = 0.01;

  const perMarket: Record<string, number> = {};
  for (const b of buckets.values()) {
    const open = b.buySize - b.sellSize;
    if (Math.abs(open) > CLOSED_EPSILON) continue; // position still open
    perMarket[b.conditionId] = (perMarket[b.conditionId] ?? 0) + b.cashflow;
  }

  let totalPnl = 0;
  for (const v of Object.values(perMarket)) totalPnl += v;

  return { totalPnl, perMarket };
}

// ─── Shared data-api `/activity` fetcher ────────────────────────────
//
// Both `/api/history` (all-time) and `/api/cockpit` (needs per-market
// cashflow) call the same endpoint with the same shape. Keeping the
// pagination loop here means the two routes can never drift on row
// parsing or the cutoff semantics.

const DATA_API = "https://data-api.polymarket.com";
const PAGE_SIZE = 100;
/** Hard ceiling on pages fetched — protects against an unbounded history. */
const SAFETY_PAGES = 200;

function parseActivityRow(raw: unknown): RawActivity {
  const row = (raw ?? {}) as Record<string, unknown>;
  return {
    type: String(row["type"] ?? ""),
    side: String(row["side"] ?? ""),
    usdcSize: Number(row["usdcSize"] ?? 0),
    // `size` is the token count for TRADE rows. REWARD/MAKER_REBATE rows
    // either omit the field or set it to 0 — Number(undefined) → NaN, so
    // coalesce to 0 to keep downstream filters happy.
    size: Number(row["size"] ?? 0),
    asset: String(row["asset"] ?? ""),
    timestamp: Number(row["timestamp"] ?? 0),
    transactionHash: String(row["transactionHash"] ?? ""),
    conditionId: String(row["conditionId"] ?? ""),
  };
}

/**
 * Fetch pages from the activity endpoint until exhausted OR — if
 * `sinceSeconds` is provided — until a page contains an item older than
 * the cutoff (the list is newest-first, so subsequent pages can only be
 * older).
 *
 * Throws on non-ok HTTP. Callers that want to fail soft should catch.
 */
export async function fetchAllActivity(
  address: string,
  opts: { sinceSeconds?: number } = {},
): Promise<RawActivity[]> {
  const cutoff = opts.sinceSeconds;
  const all: RawActivity[] = [];

  for (let page = 0; page < SAFETY_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const url = `${DATA_API}/activity?user=${address}&limit=${PAGE_SIZE.toString()}&offset=${offset.toString()}`;
    // `next.revalidate` is a Next.js-specific RequestInit extension. Cast
    // via `RequestInit` + extra field so the helper still type-checks when
    // imported from the bot package (which doesn't see Next's type augments).
    const res = await fetch(url, { next: { revalidate: 0 } } as RequestInit & {
      next?: { revalidate: number };
    });
    if (!res.ok) throw new Error(`Activity API returned ${res.status.toString()}`);

    const body = (await res.json()) as unknown;
    if (!Array.isArray(body) || body.length === 0) break;

    let hitOldData = false;
    for (const item of body) {
      const parsed = parseActivityRow(item);
      if (cutoff !== undefined && parsed.timestamp < cutoff) {
        hitOldData = true;
        continue;
      }
      all.push(parsed);
    }

    if (hitOldData || body.length < PAGE_SIZE) break;
  }

  return all;
}

/**
 * Returns the Unix timestamp (seconds) of UTC midnight today.
 * Using UTC keeps the cutoff timezone-agnostic and consistent with
 * Polymarket's own timestamp convention.
 */
export function midnightUtcSeconds(): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000;
}

/**
 * Fetch activity since UTC midnight today.
 * Returns `[]` (not throw) on error so callers can degrade gracefully.
 */
export async function fetchRecentActivity(address: string): Promise<RawActivity[]> {
  try {
    return await fetchAllActivity(address, { sinceSeconds: midnightUtcSeconds() });
  } catch {
    return [];
  }
}

/** Extract just the TRADE rows from an activity list, shaped for `computeCashflowPnl`. */
export function tradesFromActivity(
  items: ReadonlyArray<RawActivity>,
): RawTradeActivity[] {
  const trades: RawTradeActivity[] = [];
  for (const it of items) {
    if (it.type !== "TRADE") continue;
    trades.push({
      side: it.side,
      usdcSize: it.usdcSize,
      size: it.size,
      asset: it.asset,
      conditionId: it.conditionId,
    });
  }
  return trades;
}
