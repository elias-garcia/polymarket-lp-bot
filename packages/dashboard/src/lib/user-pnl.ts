/**
 * Polymarket's official user-PnL endpoint.
 *
 * Replaces the in-house `computeCashflowPnl` cashflow ledger that lived
 * in `activity-pnl.ts`. Two reasons we prefer the upstream number:
 *
 *   1. **Mark-to-market on open positions.** Cashflow PnL excluded any
 *      bucket whose BUY/SELL token sizes didn't match within an
 *      epsilon, which led to the Khamenei 2026 Iran market (BUY 1173 /
 *      SELL 1172.981281, residual 0.018719) being permanently flagged
 *      "open" and its $762 of realised proceeds never surfacing.
 *      Polymarket's PnL endpoint values open inventory at current mid
 *      and sidesteps the question entirely.
 *
 *   2. **One source of truth for the headline number.** The figure
 *      Polymarket shows on its own dashboard is what the operator
 *      mentally compares against; deriving our own ledger guarantees
 *      drift the moment Polymarket adjusts a fee/rebate scheme or
 *      changes its accounting basis. Using the same upstream number
 *      makes the two views agree by construction.
 *
 * Endpoint: `GET https://user-pnl-api.polymarket.com/user-pnl`
 * Query parameters:
 *   • `user_address` — wallet (proxy address for safe-wallet bots).
 *   • `interval` — `"1d"`, `"1w"`, `"1m"`, `"all"`, etc. Time window.
 *   • `fidelity` — `"1h"`, `"1d"` etc. Sample spacing within the window.
 *
 * Response: an array of `{t: unix_seconds, p: cumulative_pnl_usdc}` points
 * ordered chronologically (oldest first). The PnL value is CUMULATIVE — the
 * last point is the total PnL at that timestamp, not the delta over the
 * window. To get "PnL change in the last 24h", subtract the first point's
 * `p` from the last point's `p`.
 *
 * Empty / malformed responses degrade to `{ totalPnl: 0, points: [] }` so
 * a flaky upstream doesn't break the page that depends on this number.
 */

const USER_PNL_API = "https://user-pnl-api.polymarket.com";

/** A single (timestamp, cumulative-PnL) point from the upstream series. */
export type PnlPoint = Readonly<{
  /** Unix timestamp (seconds). */
  t: number;
  /** Cumulative PnL in USDC at this timestamp. */
  p: number;
}>;

export type UserPnlInterval = "1d" | "1w" | "1m" | "1y" | "all";
export type UserPnlFidelity = "1h" | "6h" | "1d" | "1w";

export type UserPnlResult = Readonly<{
  /**
   * The headline number for the requested window. For `interval=all` this
   * is the cumulative all-time PnL (last point's `p`); for any bounded
   * window this is the *delta* (last − first) so callers don't have to
   * remember whether the upstream is cumulative or windowed.
   *
   * Returns 0 when the upstream returns an empty series — semantically
   * "no PnL movement", which is correct for a fresh wallet.
   */
  pnlUsdc: number;
  /** Raw time series, oldest first. Useful for charting if the caller wants. */
  points: PnlPoint[];
  /** True when upstream returned a non-2xx or unparseable body. */
  errored: boolean;
  /** Diagnostic — populated only when `errored === true`. */
  errorMessage: string | null;
}>;

/**
 * Fetch the cumulative PnL series and reduce it to a single headline
 * number. See module docstring for window-vs-cumulative semantics.
 *
 * The function is intentionally fail-soft: a network blip or upstream
 * 5xx returns `pnlUsdc: 0, errored: true` rather than throwing. The
 * caller's UI is responsible for rendering the error state if it cares
 * (today neither cockpit nor history surfaces the diagnostic — the PnL
 * tile just shows 0 — but the field is here when we need it).
 */
export async function fetchUserPnl(
  address: string,
  interval: UserPnlInterval,
  fidelity: UserPnlFidelity,
): Promise<UserPnlResult> {
  const url = `${USER_PNL_API}/user-pnl?user_address=${address}&interval=${interval}&fidelity=${fidelity}`;
  try {
    // `next.revalidate: 0` opts out of Next.js's per-request fetch cache so
    // the dashboard always sees fresh PnL — same convention used by
    // `fetchAllActivity` in activity-pnl.ts.
    const res = await fetch(url, { next: { revalidate: 0 } } as RequestInit & {
      next?: { revalidate: number };
    });
    if (!res.ok) {
      return {
        pnlUsdc: 0,
        points: [],
        errored: true,
        errorMessage: `user-pnl API returned ${res.status.toString()}`,
      };
    }
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) {
      return {
        pnlUsdc: 0,
        points: [],
        errored: true,
        errorMessage: "user-pnl API returned non-array body",
      };
    }
    const points: PnlPoint[] = [];
    for (const raw of body) {
      const row = (raw ?? {}) as Record<string, unknown>;
      const t = Number(row["t"]);
      const p = Number(row["p"]);
      if (!Number.isFinite(t) || !Number.isFinite(p)) continue;
      points.push({ t, p });
    }
    if (points.length === 0) {
      return { pnlUsdc: 0, points: [], errored: false, errorMessage: null };
    }
    // Cumulative series: the LAST point is the running total at its
    // timestamp. For `interval=all` that IS the headline figure. For any
    // bounded window we want the delta over the window (last − first), so
    // a flat day with no trade activity reports ~$0 instead of "the
    // wallet's all-time PnL up to today".
    const last = points[points.length - 1]!;
    const first = points[0]!;
    const pnlUsdc = interval === "all" ? last.p : last.p - first.p;
    return {
      pnlUsdc,
      points,
      errored: false,
      errorMessage: null,
    };
  } catch (err) {
    return {
      pnlUsdc: 0,
      points: [],
      errored: true,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
