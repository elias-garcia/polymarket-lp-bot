/**
 * Polymarket data-api `/activity` fetcher and the row shape it returns.
 *
 * The dashboard used to derive its headline P&L from this feed via an
 * in-house `computeCashflowPnl` helper; that approach was retired in
 * favour of Polymarket's own `user-pnl` endpoint (see lib/user-pnl.ts).
 * This file now only owns the activity-row plumbing — rewards / maker
 * rebates / fill counts — that the upstream PnL endpoint doesn't cover.
 */

const DATA_API = "https://data-api.polymarket.com";
const PAGE_SIZE = 100;
/**
 * Hard ceiling on pages fetched — protects against an unbounded history.
 *
 * 1000 pages × 100 rows = 100k activity rows. Each maker rebate, reward, and
 * partial trade fill is one row, so an active LP wallet can accumulate rows
 * fast: a bot at 100 placements/day with 2 partial fills each + daily LP +
 * one rebate per fill = ~300 rows/day, hitting 100k around day 330.
 *
 * Hitting the cap raises a `truncated` flag so the UI can warn the
 * operator that older history rows weren't fetched. The headline P&L
 * itself is now sourced from `fetchUserPnl` (server-side over the full
 * wallet history), so truncation no longer affects that figure — only
 * fillCount, rewardsUsdc and the rewards/rebate listing rendered from
 * this feed.
 */
const SAFETY_PAGES = 1000;

/**
 * A fully-typed activity item as returned by data-api `/activity`.
 * Includes reward/rebate entries plus trades.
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
 *
 * The plain `fetchAllActivity` returns just the rows, dropping the
 * truncation signal. Callers that need to know whether the SAFETY_PAGES
 * cap was hit (so they can warn the operator) should call
 * `fetchAllActivityWithMeta` instead.
 */
export async function fetchAllActivity(
  address: string,
  opts: { sinceSeconds?: number } = {},
): Promise<RawActivity[]> {
  const { rows } = await fetchAllActivityWithMeta(address, opts);
  return rows;
}

export type FetchActivityResult = Readonly<{
  rows: RawActivity[];
  /**
   * True when the fetch hit `SAFETY_PAGES` without seeing an empty page.
   * Caller-visible signal that older rows may exist beyond what was
   * returned. Headline P&L is unaffected (see `fetchUserPnl`); only
   * fill counts and rewards/rebate aggregates are lower-bound when set.
   */
  truncated: boolean;
  /** Total number of pages actually fetched (1-based count). */
  pagesFetched: number;
}>;

export async function fetchAllActivityWithMeta(
  address: string,
  opts: { sinceSeconds?: number } = {},
): Promise<FetchActivityResult> {
  const cutoff = opts.sinceSeconds;
  const rows: RawActivity[] = [];
  let truncated = false;
  let pagesFetched = 0;

  for (let page = 0; page < SAFETY_PAGES; page++) {
    pagesFetched = page + 1;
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
    if (!Array.isArray(body) || body.length === 0) {
      // Clean exit: server returned an empty page, no more rows exist.
      return { rows, truncated: false, pagesFetched };
    }

    let hitOldData = false;
    for (const item of body) {
      const parsed = parseActivityRow(item);
      if (cutoff !== undefined && parsed.timestamp < cutoff) {
        hitOldData = true;
        continue;
      }
      rows.push(parsed);
    }

    // `body.length < PAGE_SIZE` means the server gave us a short page,
    // implying we've reached the end (no more rows). `hitOldData` means
    // the cutoff was crossed. Either way, exit cleanly without flagging
    // truncation — the caller has all the rows that match its window.
    if (hitOldData || body.length < PAGE_SIZE) {
      return { rows, truncated: false, pagesFetched };
    }
  }

  // Loop ran to SAFETY_PAGES without seeing an empty page or a short page,
  // and the cutoff (if any) was never crossed. Older rows may still exist
  // beyond what we fetched.
  truncated = true;
  return { rows, truncated, pagesFetched };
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
