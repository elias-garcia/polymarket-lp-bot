import { z } from "zod";
import type { ApiConfig } from "../domain/config";
import type { LogAdapter } from "../domain/log";
import type { MarketId, TokenId } from "../domain/market";

/**
 * Polymarket data-api adapter (read-only).
 *
 * The data-api (https://data-api.polymarket.com) is the user-facing, derived
 * view that powers the Polymarket web app's portfolio pages. It is the
 * authoritative source of truth for on-chain position balances because it
 * joins CTF transfer logs against market metadata and folds in all sides of
 * a user's history (buys, sells, merges, redemptions).
 *
 * The LP bot reads it once at boot to rebuild `state.openPositions` from
 * what the wallet actually holds on-chain. No polling — fills during the
 * session are tracked by the fill-handler and any rollover is picked up by
 * the next boot.
 *
 * ── Typing discipline ───────────────────────────────────────────────────
 *
 * This adapter uses STRICT Zod schemas with no `.default()`, no silent
 * fallbacks, and no `?? 0` coercions. A position the API returns in an
 * unexpected shape is logged and dropped — never silently substituted with
 * a zero or an empty string that could feed the unwind engine a bogus
 * price / size / tokenId.
 *
 * The endpoint response array is validated element-by-element so one bad
 * row doesn't poison the rest of the response.
 */

// ─── Position schema ────────────────────────────────────────────────────

/**
 * Strict schema for a single data-api `/positions` row.
 *
 * Only the fields the LP bot actually consumes are validated. Extra fields
 * (title, slug, icon, cashPnl, …) are ignored without erroring via Zod's
 * default object-mode (non-strict) behaviour, but every field we DO consume
 * must be present and of the exact expected type — no coercion, no defaults.
 */
const rawPositionSchema = z.object({
  /** Condition ID (32-byte hex). Non-empty. */
  conditionId: z.string().min(1),
  /** Outcome token ID (uint256 as decimal string). Non-empty. */
  asset: z.string().min(1),
  /** Wallet holding this position. Non-empty. */
  proxyWallet: z.string().min(1),
  /** Outstanding position size, in token units. Must be finite and positive. */
  size: z.number().finite().positive(),
  /** Average fill price, in USDC. Must be finite and strictly between 0 and 1. */
  avgPrice: z.number().finite().gt(0).lt(1),
  /** Outcome label ("Yes"/"No" or team/option name). Non-empty. */
  outcome: z.string().min(1),
  /** 0-indexed outcome position. For binary markets 0 = first token, 1 = second. */
  outcomeIndex: z.number().int().nonnegative(),
  /** Whether the position lives in a negRisk (multi-outcome) market. */
  negativeRisk: z.boolean(),
});

const positionsResponseSchema = z.array(z.unknown());

export type RawDataApiPosition = z.output<typeof rawPositionSchema>;

/** Position as surfaced by the adapter — already validated and typed. */
export type UserPosition = Readonly<{
  marketId: MarketId;
  tokenId: TokenId;
  /** Wallet that holds this position. Returned for audit / sanity checks. */
  proxyWallet: string;
  size: number;
  avgPrice: number;
  outcome: string;
  outcomeIndex: number;
  negRisk: boolean;
}>;

// ─── Adapter ────────────────────────────────────────────────────────────

export type HttpDataApiAdapter = {
  /**
   * Fetch all open positions for `walletAddress` from data-api.
   *
   * Only positions with `size >= sizeThreshold` are returned by the API
   * (defaults to 1.0 server-side, overridden here to 0 so we see every
   * non-zero holding — the unwind engine's dust threshold is the real floor).
   *
   * Rows that fail strict schema validation are logged and dropped. This
   * function throws only on network / HTTP error. An empty array is a
   * valid, successful response meaning "the wallet holds nothing".
   */
  fetchUserPositions(walletAddress: string): Promise<ReadonlyArray<UserPosition>>;
};

export type HttpDataApiAdapterDeps = Readonly<{
  apiConfig: ApiConfig;
  log: LogAdapter;
  /** Injectable fetch for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}>;

export function createHttpDataApiAdapter(
  { apiConfig, log, fetchImpl = fetch }: HttpDataApiAdapterDeps,
): HttpDataApiAdapter {
  /**
   * Size threshold passed to the API. 0 = return every non-zero position.
   * Filtering against dust happens downstream in the position reducer.
   */
  const SIZE_THRESHOLD = 0;

  /**
   * Upper bound from the data-api docs (`limit` is capped server-side at 500).
   * The LP bot's wallet rarely holds more than a handful of positions at once,
   * so one page is enough; we still defensively paginate if the first page
   * returns a full 500 rows.
   */
  const PAGE_SIZE = 500;

  async function fetchUserPositions(walletAddress: string): Promise<ReadonlyArray<UserPosition>> {
    if (walletAddress.length === 0) {
      throw new Error("fetchUserPositions: walletAddress must be non-empty");
    }

    const collected: UserPosition[] = [];
    let offset = 0;

    while (true) {
      const url =
        `${apiConfig.dataApiUrl}/positions` +
        `?user=${encodeURIComponent(walletAddress)}` +
        `&sizeThreshold=${SIZE_THRESHOLD.toString()}` +
        `&limit=${PAGE_SIZE.toString()}` +
        `&offset=${offset.toString()}`;

      log.debug({ url, offset }, "Data-API: fetching /positions page");

      const res = await fetchImpl(url);
      if (!res.ok) {
        const text = await res.text().catch(() => "<unreadable>");
        throw new Error(
          `GET /positions failed (${res.status.toString()}): ${text}`,
        );
      }

      const json: unknown = await res.json();
      const rowsParse = positionsResponseSchema.safeParse(json);
      if (!rowsParse.success) {
        throw new Error(
          `GET /positions returned non-array body: ${rowsParse.error.message}`,
        );
      }
      const rows = rowsParse.data;

      for (const row of rows) {
        const parsed = rawPositionSchema.safeParse(row);
        if (!parsed.success) {
          log.warn(
            { issues: parsed.error.issues, row },
            "Data-API: dropping position row — failed schema validation",
          );
          continue;
        }
        const r = parsed.data;
        collected.push({
          marketId: r.conditionId,
          tokenId: r.asset,
          proxyWallet: r.proxyWallet,
          size: r.size,
          avgPrice: r.avgPrice,
          outcome: r.outcome,
          outcomeIndex: r.outcomeIndex,
          negRisk: r.negativeRisk,
        });
      }

      if (rows.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    log.info(
      { walletAddress, count: collected.length },
      "Data-API: fetched user positions",
    );
    return collected;
  }

  return { fetchUserPositions };
}
