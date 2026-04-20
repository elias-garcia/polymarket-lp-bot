/**
 * Cashflow-only P&L from Polymarket activity records.
 *
 * The dashboard P&L must always be derived from the wallet's actual trade
 * history (data-api `/activity`), not from the bot's DB. The DB-stored
 * `realizedPnl` was based on dump spread cost only and missed the BUY-side
 * cost basis entirely, which led to a +$3k headline figure when the wallet
 * was actually down ~$2k.
 *
 * Formula (per market, then summed):
 *   pnl = Σ SELL.usdcSize  −  Σ BUY.usdcSize
 *
 * Open inventory is intentionally NOT marked-to-market here. Tokens the bot
 * still holds count as a negative until they are sold or resolved. This
 * matches the actual USDC that has moved in/out of the wallet and is the
 * same number a user would compute by hand from Polymarket's UI.
 */

export type RawTradeActivity = Readonly<{
  /** "BUY" or "SELL" — case-sensitive as returned by the activity endpoint. */
  side: string;
  /** USDC notional for this fill (price × size, no fees). */
  usdcSize: number;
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
 * Group trades by conditionId, sum SELL proceeds and subtract BUY costs,
 * return per-market and total.
 *
 * Trades with empty/missing conditionId are bucketed under "unknown" so
 * they're still reflected in the total — silently dropping them would hide
 * money movement from the operator.
 *
 * Only markets with BOTH a BUY and a SELL in the window are included:
 *
 *   BUY-only  (fill with no dump yet): position is still open — no realized
 *     P&L. Counting the BUY cost would show a large loss that disappears
 *     tomorrow when the dump arrives, making daily figures misleading.
 *
 *   SELL-only (dump whose fill was before the window): the buy cost is not
 *     in the window, so counting just the proceeds would show phantom profit.
 *
 * Both cases are excluded so the metric only reflects completed round-trips.
 */
export function computeCashflowPnl(
  trades: ReadonlyArray<RawTradeActivity>,
): CashflowPnlResult {
  const perMarket: Record<string, number> = {};

  const marketsWithBuy  = new Set<string>();
  const marketsWithSell = new Set<string>();
  for (const t of trades) {
    if (!Number.isFinite(t.usdcSize) || t.usdcSize === 0) continue;
    const key = t.conditionId !== "" ? t.conditionId : "unknown";
    if (t.side === "BUY")  marketsWithBuy.add(key);
    if (t.side === "SELL") marketsWithSell.add(key);
  }

  for (const t of trades) {
    if (!Number.isFinite(t.usdcSize) || t.usdcSize === 0) continue;
    const key = t.conditionId !== "" ? t.conditionId : "unknown";
    // Require both sides in the window — incomplete round-trips are excluded.
    if (!marketsWithBuy.has(key) || !marketsWithSell.has(key)) continue;
    const signed = t.side === "SELL"
      ? t.usdcSize
      : t.side === "BUY"
        ? -t.usdcSize
        : 0;
    if (signed === 0) continue;
    perMarket[key] = (perMarket[key] ?? 0) + signed;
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
    trades.push({ side: it.side, usdcSize: it.usdcSize, conditionId: it.conditionId });
  }
  return trades;
}
