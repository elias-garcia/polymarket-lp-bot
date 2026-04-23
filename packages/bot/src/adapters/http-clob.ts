import { createHmac } from "node:crypto";
import { z } from "zod";
import type { MarketId, TokenId, Orderbook } from "../domain/market";
import type { OrderId } from "../domain/order";
import type { ApiConfig } from "../domain/config";
import type { SignedOrder } from "./chain";
import { request, batched } from "../utils/http";
import type { HttpMethod } from "../utils/http";
import type { LogAdapter } from "../domain/log";

// ─── Request/Response Types ───────────────────────────────────────

export type PlaceOrderRequest = Readonly<{
  tokenId: TokenId;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  /** Pre-signed EIP-712 order from the chain adapter. */
  signedOrder: SignedOrder;
  /**
   * Override the order type sent in the API body.
   * Defaults to "GTC" (expiration === "0") or "GTD" (non-zero expiration).
   *
   * "FOK" (Fill-Or-Kill): exchange fills the full order immediately or cancels
   *   atomically — no partial fills, no resting order left behind.
   *
   * "FAK" (Fill-And-Kill): exchange fills whatever depth is available right now
   *   and cancels the remainder. Allows partial fills. Preferred for dump orders
   *   because partial liquidation is always better than zero liquidation.
   */
  orderType?: "GTC" | "GTD" | "FOK" | "FAK";
  /**
   * When true, the exchange rejects (does not fill) the order if it would
   * immediately cross the spread as a taker. Only valid for GTC/GTD orders —
   * incompatible with FOK/FAK which are taker-only order types.
   *
   * Use for all LP resting orders so the bot is always the maker and never
   * accidentally takes liquidity during a race condition where the book moves
   * between computing the price and the POST reaching the exchange.
   */
  postOnly?: boolean;
}>;

export type PlaceOrderResponse = Readonly<{
  orderId: OrderId;
  /** "matched" | "live" | "unmatched" | ... — raw status from CLOB. */
  status: string;
  /**
   * Size of the order that matched (in token units — YES/NO shares).
   * 0 if the order rested (status="live") or was entirely unmatched.
   */
  makingAmount: number;
  /**
   * Counter-currency amount received/paid for the matched portion (USDC).
   * 0 if nothing matched.
   */
  takingAmount: number;
  /**
   * On-chain settlement tx hashes for the matched portion.
   * Non-empty only when `status === "matched"` and settlement has been
   * submitted on-chain. REQUIRED signal that a FAK actually filled —
   * `status: "matched"` alone can be reverted (MATCHED → FAILED on-chain),
   * so downstream code should require non-empty `transactionsHashes` before
   * treating a dump as completed.
   */
  transactionsHashes: ReadonlyArray<string>;
}>;

export type CancelOrderResponse = Readonly<{
  orderId: OrderId;
  cancelled: boolean;
}>;

/** Result of a batch or market-level cancel operation. */
export type CancelBatchResponse = Readonly<{
  cancelled: ReadonlyArray<OrderId>;
  failed: ReadonlyArray<OrderId>;
}>;

// ─── Open Order / Trade Response Types ───────────────────────────

export type OpenOrder = Readonly<{
  id: string;
  market: MarketId;
  tokenId: TokenId;
  side: "BUY" | "SELL";
  originalSize: number;
  sizeMatched: number;
  price: number;
  orderType: string;
  createdAt: number;
}>;

export type Trade = Readonly<{
  id: string;
  market: MarketId;
  tokenId: TokenId;
  side: "BUY" | "SELL";
  size: number;
  price: number;
  matchTime: string;
  traderSide: "MAKER" | "TAKER";
}>;

// ─── CLOB Adapter Interface ──────────────────────────────────────

export type HttpClobAdapter = {
  /** The derived L2 credentials (needed by the user WS adapter). */
  readonly credentials: L2Credentials;

  /** Place a single order on the CLOB. */
  postOrder(request: PlaceOrderRequest): Promise<PlaceOrderResponse>;

  /**
   * Place multiple orders.
   * The adapter handles chunking into API-sized batches internally.
   */
  postOrders(
    requests: ReadonlyArray<PlaceOrderRequest>,
  ): Promise<ReadonlyArray<PlaceOrderResponse>>;

  /** Cancel a single order by its order ID. */
  cancelOrder(orderId: OrderId): Promise<CancelOrderResponse>;

  /**
   * Cancel multiple orders by their order IDs.
   * The adapter handles chunking into API-sized batches internally.
   */
  cancelOrders(orderIds: ReadonlyArray<OrderId>): Promise<CancelBatchResponse>;

  /** Cancel all orders for a specific market + token (single API call). */
  cancelMarketOrders(marketId: MarketId, tokenId: TokenId): Promise<CancelBatchResponse>;

  /** Cancel all open orders for the user across all markets (single API call). */
  cancelAll(): Promise<CancelBatchResponse>;

  /** Get current orderbook snapshot. */
  getOrderbook(tokenId: TokenId): Promise<Orderbook>;

  /** Get current midpoint price. */
  getMidpoint(tokenId: TokenId): Promise<number>;

  /** Fetch all open orders for the authenticated user. */
  getOpenOrders(): Promise<ReadonlyArray<OpenOrder>>;

  /** Fetch recent trades for the authenticated user. */
  getRecentTrades(): Promise<ReadonlyArray<Trade>>;

  /**
   * Fetch raw market metadata by conditionId.
   * Used by the reward scanner to resolve token IDs and event start times
   * when the rewards API doesn't include them.
   *
   * Returns a discriminated union so callers can surface the specific failure
   * reason (HTTP status, schema error, network timeout) in the dashboard rather
   * than silently discarding all diagnostic info under a generic "CLOB Error".
   */
  getMarket(conditionId: string): Promise<{ ok: true; market: ClobMarket } | { ok: false; error: string }>;

  /**
   * Fetch the authenticated user's per-wallet, per-market LP reward earnings
   * for the given UTC date (YYYY-MM-DD). Uses GET /rewards/user/markets.
   *
   * Returns the user's actual pro-rata share of each market's reward pool —
   * i.e. the same numbers shown on the Polymarket website.
   * Returns an empty array if the call fails.
   */
  fetchUserEarnings(date: string): Promise<ReadonlyArray<UserMarketEarning>>;
};

/** Per-wallet, per-market reward earnings for one UTC day. */
export type UserMarketEarning = Readonly<{
  conditionId: string;
  /** The user's share of this market's reward pool (0–100%). */
  earningPercentage: number;
  /** Actual USDC earned by this wallet in this market on this date. */
  earningsUsdc: number;
  /** The market's configured rate (USDC/day) — same as the rewards API. */
  ratePerDay: number;
}>;

// ─── CLOB Market (GET /markets/:conditionId) ─────────────────────

const clobMarketSchema = z
  .object({
    condition_id: z.string(),
    tokens: z.array(z.object({ outcome: z.string(), token_id: z.string() })).optional(),
    /**
     * Scheduled game/event start time (ISO 8601).
     * Present on sports markets — this is when the event begins, NOT when it resolves.
     */
    game_start_time: z.string().nullable().optional(),
    /**
     * Market's scheduled end/resolution time (ISO 8601).
     * API occasionally returns `null` for markets without a hard end date
     * (e.g. open-ended sports markets). Not consumed downstream — kept
     * permissive so one null field doesn't poison the whole market fetch.
     */
    end_date_iso: z.string().nullable().optional(),
    neg_risk: z.boolean().optional(),
    neg_risk_market_id: z.string().nullable().optional(),
    /**
     * Minimum price tick for this market (e.g. 0.01 or "0.01").
     * API may return either a number or a string — coerce to number.
     */
    minimum_tick_size: z.union([z.number(), z.string().transform(Number)]).optional(),
    /**
     * Maker fee rate in basis points for this market.
     * LP reward markets typically have 0 maker fee to incentivise liquidity.
     * Must be embedded in the EIP-712 signed order struct or the exchange
     * will reject the order with "invalid fee rate".
     * API may return a number or string — coerce to number. Defaults to 0.
     */
    maker_base_fee: z.union([z.number(), z.string().transform(Number)]).optional(),
    /**
     * Minimum order size in tokens (e.g. 5). Exchange rejects FAKs below this.
     * API may return a number or string — coerce to number. Defaults to 5 if absent.
     */
    minimum_order_size: z.union([z.number(), z.string().transform(Number)]).optional(),
  })
  .transform((raw) => ({
    conditionId: raw.condition_id,
    /** Kickoff time for sports markets. Null/absent for non-sports markets. */
    gameStartTime: raw.game_start_time ?? null,
    // Try YES/NO by name first; fall back to first/second token for match
    // markets where outcomes are team or player names.
    yesTokenId:
      (raw.tokens?.find((t) => t.outcome.toLowerCase() === "yes") ?? raw.tokens?.[0])?.token_id,
    noTokenId:
      (raw.tokens?.find((t) => t.outcome.toLowerCase() === "no") ?? raw.tokens?.[1])?.token_id,
    negRisk: raw.neg_risk ?? false,
    negRiskMarketId: raw.neg_risk_market_id ?? null,
    /** Minimum tick size in price units (e.g. 0.01). Falls back to 0.01 if absent. */
    tickSize: raw.minimum_tick_size ?? 0.01,
    /**
     * Maker fee rate in basis points. 0 for LP reward markets (most common).
     * Used to populate feeRateBps in the EIP-712 signed order struct.
     */
    makerFeeRate: raw.maker_base_fee ?? 0,
    /**
     * Minimum order size in tokens. Used as the per-position dust threshold
     * so the unwind engine stops retrying once the remaining size can no
     * longer meet the exchange's minimum (CLOB rejects FAKs below this).
     * Falls back to 5 — the most common floor on Polymarket.
     */
    minOrderSize: raw.minimum_order_size ?? 5,
  }));

export type ClobMarket = z.output<typeof clobMarketSchema>;

// ─── Credential types ───────────────────────────────────────────

export type L2Credentials = Readonly<{
  key: string;
  secret: string;
  passphrase: string;
}>;

// ─── Response schemas (with transforms to domain types) ─────────

const placeOrderResponseSchema = z
  .object({
    success: z.boolean(),
    errorMsg: z.string().optional(),
    orderID: z.string().optional(),
    status: z.string().optional(),
    makingAmount: z.string().optional(),
    takingAmount: z.string().optional(),
    transactionsHashes: z.array(z.string()).optional(),
  })
  .transform((res): PlaceOrderResponse => {
    // The API sometimes returns success:true with an empty orderID and a
    // non-empty errorMsg when the order is rejected at the matching engine
    // level (e.g. wrong feeRateBps). Treat a missing/empty orderID as failure.
    const orderId = res.orderID ?? "";
    if (!res.success || orderId === "") {
      throw new Error(
        `Order rejected by exchange: "${res.errorMsg ?? "no error message"}" (raw: ${JSON.stringify(res)})`,
      );
    }
    const makingAmount = res.makingAmount !== undefined && res.makingAmount !== ""
      ? parseFloat(res.makingAmount)
      : 0;
    const takingAmount = res.takingAmount !== undefined && res.takingAmount !== ""
      ? parseFloat(res.takingAmount)
      : 0;
    return {
      orderId,
      status: res.status ?? "",
      makingAmount: Number.isFinite(makingAmount) ? makingAmount : 0,
      takingAmount: Number.isFinite(takingAmount) ? takingAmount : 0,
      transactionsHashes: res.transactionsHashes ?? [],
    };
  });


const orderbookLevelSchema = z
  .object({ price: z.string(), size: z.string() })
  .transform((l) => ({ price: parseFloat(l.price), size: parseFloat(l.size) }));

const orderbookSchema = z.object({
  market: z.string(),
  asset_id: z.string(),
  bids: z.array(orderbookLevelSchema),
  asks: z.array(orderbookLevelSchema),
});

/** POST /books returns an array — one entry per requested token_id. */
const orderbookBatchSchema = z.array(orderbookSchema);

const midpointSchema = z
  .object({ mid: z.string() })
  .transform((res) => parseFloat(res.mid));

// The CLOB API returns `not_canceled` as either:
//   - an object map  { "orderId": "reason", ... }  (most endpoints)
//   - an empty object {}  (all orders cancelled successfully)
// Preserve the reason map so callers can log why individual orders failed.
const cancelResponseSchema = z
  .object({
    not_canceled: z
      .union([z.array(z.string()), z.record(z.string(), z.string())])
      .transform((val): Record<string, string> =>
        Array.isArray(val)
          ? Object.fromEntries(val.map((id) => [id, "unknown"]))
          : val,
      ),
  });

const credentialsSchema = z
  .object({ apiKey: z.string(), secret: z.string(), passphrase: z.string() })
  .transform(
    (c): L2Credentials => ({ key: c.apiKey, secret: c.secret, passphrase: c.passphrase }),
  );

const openOrderSchema = z
  .object({
    id: z.string(),
    market: z.string(),
    asset_id: z.string(),
    side: z.enum(["BUY", "SELL"]),
    original_size: z.string(),
    size_matched: z.string(),
    price: z.string(),
    order_type: z.string(),
    created_at: z.number(),
  })
  .transform(
    (o): OpenOrder => ({
      id: o.id,
      market: o.market,
      tokenId: o.asset_id,
      side: o.side,
      originalSize: parseFloat(o.original_size),
      sizeMatched: parseFloat(o.size_matched),
      price: parseFloat(o.price),
      orderType: o.order_type,
      createdAt: o.created_at,
    }),
  );

const openOrdersPageSchema = z.object({
  data: z.array(openOrderSchema),
  next_cursor: z.string(),
});

// ─── /rewards/user/markets — per-wallet, per-market earnings ────

/**
 * Schema for one item in GET /rewards/user/markets.
 *
 * The API returns per-market user earnings for a given date.
 * `earning_percentage` is the user's share of the reward pool (0-100).
 * `earnings` is an array of per-asset earning amounts (USDC / POLY).
 *
 * We sum the USDC earnings across assets using the asset_rate to convert
 * non-USDC assets (POLY etc) into USDC equivalent.
 * In practice Polymarket currently pays in USDC only, so the sum is just
 * the single earnings entry.
 */
const userRewardsMarketSchema = z
  .object({
    condition_id: z.string(),
    earning_percentage: z.number(),
    earnings: z
      .array(
        z.object({
          earnings: z.number(),
          asset_rate: z.number(),
        }),
      )
      .optional(),
    rewards_config: z
      .array(z.object({ rate_per_day: z.number() }))
      .optional(),
  })
  .transform((raw): UserMarketEarning => {
    // Sum earnings × asset_rate across all reward assets to get USDC value.
    const earningsUsdc =
      raw.earnings?.reduce((sum, e) => sum + e.earnings * e.asset_rate, 0) ?? 0;
    const ratePerDay =
      raw.rewards_config?.reduce((sum, c) => sum + c.rate_per_day, 0) ?? 0;
    return {
      conditionId: raw.condition_id,
      earningPercentage: raw.earning_percentage,
      earningsUsdc,
      ratePerDay,
    };
  });

const userRewardsMarketsPageSchema = z.object({
  limit: z.number(),
  count: z.number(),
  next_cursor: z.string(),
  data: z.array(z.unknown()),
});

const tradeSchema = z
  .object({
    id: z.string(),
    market: z.string(),
    asset_id: z.string(),
    side: z.enum(["BUY", "SELL"]),
    size: z.string(),
    price: z.string(),
    match_time: z.string(),
    trader_side: z.enum(["MAKER", "TAKER"]),
  })
  .transform(
    (t): Trade => ({
      id: t.id,
      market: t.market,
      tokenId: t.asset_id,
      side: t.side,
      size: parseFloat(t.size),
      price: parseFloat(t.price),
      matchTime: t.match_time,
      traderSide: t.trader_side,
    }),
  );

// ─── L2 HMAC Signing ────────────────────────────────────────────

/**
 * Build the HMAC-SHA256 signature for a Polymarket CLOB request.
 *
 * Message format: `${timestamp}${method}${path}${body?}`
 *
 * The secret from Polymarket is base64url-encoded — normalize it to standard
 * base64 before decoding (replace `-`→`+`, `_`→`/`), matching the official
 * Polymarket CLOB client's key import logic.
 *
 * Output is URL-safe base64 (`+`→`-`, `/`→`_`) as required by the CLOB API.
 * Sending standard base64 (with `+` or `/`) causes 401 Unauthorized.
 */
export function buildHmacSignature(
  secret: string,
  timestamp: number,
  method: string,
  path: string,
  body?: string,
): string {
  let message = `${timestamp.toString()}${method}${path}`;

  if (body !== undefined) {
    message += body;
  }

  // Normalize base64url → standard base64 before decoding the secret
  const normalizedSecret = secret.replace(/-/g, "+").replace(/_/g, "/");
  const key = Buffer.from(normalizedSecret, "base64");
  const hmac = createHmac("sha256", key);

  hmac.update(message);

  // Output URL-safe base64 (required by Polymarket CLOB API)
  return hmac.digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

function buildL2Headers(
  walletAddress: string,
  credentials: L2Credentials,
  signatureType: number,
  method: HttpMethod,
  path: string,
  body?: string,
): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = buildHmacSignature(credentials.secret, timestamp, method, path, body);

  return {
    POLY_ADDRESS: walletAddress,             // Ethereum wallet address (0x...)
    POLY_SIGNATURE: signature,               // HMAC-SHA256, URL-safe base64
    POLY_TIMESTAMP: timestamp.toString(),
    POLY_API_KEY: credentials.key,           // API key derived from wallet
    POLY_PASSPHRASE: credentials.passphrase,
    POLY_SIGNATURE_TYPE: String(signatureType), // 0=EOA, 1=Magic, 2=Gnosis Safe
  };
}

// ─── Config & Factory ───────────────────────────────────────────

export type HttpClobAdapterDeps = {
  apiConfig: ApiConfig;
  l1Headers: Record<string, string>;
  /** Wallet signature type: 0=EOA, 1=Magic proxy, 2=Gnosis Safe proxy. Included as POLY_SIGNATURE_TYPE in L2 headers. */
  signatureType: number;
  /**
   * In proxy/Safe mode, the proxy address is the maker on all orders and the
   * address rewards are credited to. Used for per-wallet reward queries.
   * If omitted, falls back to the EOA address from l1Headers.
   */
  proxyAddress?: string | undefined;
  log: LogAdapter;
};

/**
 * Create a CLOB adapter backed by Polymarket REST API.
 *
 * Derives L2 credentials from the provided L1 auth headers,
 * then signs all subsequent HTTP calls with HMAC-SHA256.
 * Batching is handled internally per API limits.
 * Every response is validated with zod — no `as` casts.
 */
export async function createHttpClobAdapter({
  apiConfig,
  l1Headers,
  signatureType,
  proxyAddress,
  log,
}: HttpClobAdapterDeps): Promise<HttpClobAdapter> {
  const { clobUrl: apiUrl, placeBatchLimit, cancelBatchLimit } = apiConfig;

  // The wallet address is embedded in the L1 headers used to derive credentials.
  // It's required for POLY_ADDRESS in every L2 HMAC request.
  const rawAddress = l1Headers["POLY_ADDRESS"];
  if (!rawAddress) throw new Error("l1Headers missing POLY_ADDRESS — cannot build L2 headers");
  const walletAddress: string = rawAddress;

  // Rewards are credited to the proxy/Safe address (the maker on all orders).
  // Use it for per-wallet reward queries; fall back to EOA if not in proxy mode.
  const rewardsAddress: string = proxyAddress ?? walletAddress;

  // Try to derive existing API key first; if the wallet is new, create one.
  let credentials: L2Credentials;

  try {
    credentials = await request(
      apiConfig.clobUrl,
      "GET",
      "/auth/derive-api-key",
      l1Headers,
      credentialsSchema,
      log,
    );
  } catch {
    log.info({}, "No existing API key found — creating a new one");
    credentials = await request(
      apiConfig.clobUrl,
      "POST",
      "/auth/api-key",
      l1Headers,
      credentialsSchema,
      log,
    );
  }

  function headers(
    method: HttpMethod,
    path: string,
    body?: unknown,
  ): Record<string, string> {
    const serialized = body !== undefined ? JSON.stringify(body) : undefined;
    return buildL2Headers(walletAddress, credentials, signatureType, method, path, serialized);
  }

  // ── single order ──────────────────────────────────────────────

  async function postOrder(req: PlaceOrderRequest): Promise<PlaceOrderResponse> {
    // FAK (Fill-And-Kill) is a taker order; postOnly = maker-only. Combining
    // them is nonsensical — the exchange would reject or silently no-op. Guard
    // here so a future caller can't wire both flags by accident.
    if (req.orderType === "FAK" && req.postOnly === true) {
      throw new Error("Invalid order: FAK cannot be postOnly");
    }
    const body = {
      order: req.signedOrder,
      owner: credentials.key,
      orderType: req.orderType ?? (req.signedOrder.expiration !== "0" ? "GTD" : "GTC"),
      deferExec: false,
      // NOTE: field name MUST be camelCase `postOnly` — Polymarket's REST API
      // silently ignores snake_case `post_only`, which would cause the order
      // to match as a taker if the book crossed between computation and POST.
      // This was the root cause of the Varillas/Mena incident.
      ...(req.postOnly === true ? { postOnly: true } : {}),
    };

    const path = "/order";
    return request(
      apiUrl,
      "POST",
      path,
      headers("POST", path, body),
      placeOrderResponseSchema,
      log,
      body,
    );
  }

  // ── batch place ───────────────────────────────────────────────

  async function postOrders(
    requests: ReadonlyArray<PlaceOrderRequest>,
  ): Promise<ReadonlyArray<PlaceOrderResponse>> {
    if (requests.length === 0) {
      return [];
    }

    // FAK + postOnly is invalid (taker vs. maker-only). Guard the batch too.
    for (const req of requests) {
      if (req.orderType === "FAK" && req.postOnly === true) {
        throw new Error("Invalid order: FAK cannot be postOnly");
      }
    }

    const results = await batched(
      requests,
      placeBatchLimit,
      async (batch) => {
        const body = batch.map((req) => ({
          order: req.signedOrder,
          owner: credentials.key,
          // Use the caller-specified orderType if provided (e.g. "FOK" for dump orders).
          // Otherwise derive from expiration: GTD if timestamped, GTC if zero.
          orderType: req.orderType ?? (req.signedOrder.expiration !== "0" ? "GTD" : "GTC"),
          deferExec: false,
          // camelCase is required — see comment in postOrder above.
          ...(req.postOnly === true ? { postOnly: true } : {}),
        }));

        const path = "/orders";
        log.debug({ method: "POST", path, batchSize: body.length, body }, "HTTP → batch request");
        const res = await fetch(`${apiUrl}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers("POST", path, body) },
          body: JSON.stringify(body),
        });
        const rawJson: unknown = await res.json();
        log.debug({ method: "POST", path, status: res.status, body: rawJson }, "HTTP ← batch response");

        if (!res.ok) {
          throw new Error(`POST ${path} failed (${res.status.toString()}): ${JSON.stringify(rawJson)}`);
        }

        // Parse each order result independently so one rejection doesn't
        // discard the successful orders in the same batch.
        const rawArray = Array.isArray(rawJson) ? rawJson : [];
        return rawArray.map((item, i) => {
          // Check for exchange-level rejection before full schema parse.
          // PostOnly rejections are expected when the book moves between our
          // price computation and the POST arriving at the exchange — treat
          // them as a soft no-op, not a schema/protocol error.
          const raw = item as Record<string, unknown>;
          if (raw?.["success"] === false) {
            const isPostOnly = batch[i]?.postOnly === true;
            const errorMsg = raw["errorMsg"] as string | undefined;
            if (isPostOnly) {
              log.debug(
                { index: i, errorMsg },
                "PostOnly order rejected by exchange (crossed spread) — will re-quote on next book update",
              );
            } else {
              log.warn({ index: i, errorMsg, item }, "Order rejected by exchange");
            }
            return null;
          }
          const parsed = placeOrderResponseSchema.safeParse(item);
          if (!parsed.success) {
            log.warn({ index: i, item, issues: parsed.error.issues }, "Order response failed schema validation");
            return null;
          }
          return parsed.data;
        }).filter((r): r is PlaceOrderResponse => r !== null);
      },
      (error, batch) => {
        const msg = error instanceof Error ? error.message : String(error);
        log.error({ error: msg, batchSize: batch.length }, "Place orders batch failed");
        // Rethrow so the caller (e.g. executeDump) sees the rejection and does
        // not proceed as if the order was placed successfully.
        throw error;
      },
    );

    return results.flat();
  }

  // ── single cancel ─────────────────────────────────────────────

  async function cancelOrder(orderId: OrderId): Promise<CancelOrderResponse> {
    const body = { orderID: orderId };
    const path = "/order";

    try {
      const res = await request(
        apiUrl,
        "DELETE",
        path,
        headers("DELETE", path, body),
        cancelResponseSchema,
        log,
        body,
      );
      const reason = res.not_canceled[orderId];
      if (reason !== undefined) {
        log.warn({ orderId, reason }, "Order cancel rejected by exchange");
      }
      return { orderId, cancelled: reason === undefined };
    } catch {
      return { orderId, cancelled: false };
    }
  }

  // ── batch cancel ──────────────────────────────────────────────

  async function cancelOrders(
    orderIds: ReadonlyArray<OrderId>,
  ): Promise<CancelBatchResponse> {
    if (orderIds.length === 0) {
      return { cancelled: [], failed: [] };
    }

    const results = await batched<OrderId, CancelBatchResponse>(
      orderIds,
      cancelBatchLimit,
      async (batch) => {
        const body = [...batch];
        const path = "/orders";
        const res = await request(
          apiUrl,
          "DELETE",
          path,
          headers("DELETE", path, body),
          cancelResponseSchema,
          log,
          body,
        );
        // Separate "already gone" (filled or cancelled by someone else) from
        // genuine failures. "Already gone" orders should be treated as cancelled
        // so the caller emits order:cancelled and cleans up state — otherwise
        // they stay in activeOrders and generate a warning on every tick.
        const alreadyGone: string[] = [];
        const trueFailures: string[] = [];
        for (const [orderId, reason] of Object.entries(res.not_canceled)) {
          const r = (reason ?? "").toLowerCase();
          if (r.includes("already canceled") || r.includes("matched") || r.includes("can't be found")) {
            alreadyGone.push(orderId);
          } else {
            trueFailures.push(orderId);
          }
        }
        if (alreadyGone.length > 0) {
          log.debug(
            { count: alreadyGone.length, orderIds: alreadyGone },
            "Cancel: orders already gone (filled or cancelled) — removing from state",
          );
        }
        if (trueFailures.length > 0) {
          const failureDetails = Object.fromEntries(trueFailures.map((id) => [id, res.not_canceled[id]]));
          log.warn({ not_canceled: failureDetails }, "Some orders genuinely rejected by exchange during batch cancel");
        }
        const trueFailureSet = new Set(trueFailures);
        return {
          // Treat "already gone" as cancelled so state is cleaned up
          cancelled: [...batch.filter((id) => !trueFailureSet.has(id)), ...alreadyGone],
          failed: trueFailures,
        };
      },
      (error, batch) => {
        log.error({ err: error, batchSize: batch.length }, "Cancel orders batch failed");
        return { cancelled: [], failed: [...batch] };
      },
    );

    return {
      cancelled: results.flatMap((r) => r.cancelled),
      failed: results.flatMap((r) => r.failed),
    };
  }

  // ── market-level cancel ───────────────────────────────────────

  async function cancelMarketOrders(
    marketId: MarketId,
    tokenId: TokenId,
  ): Promise<CancelBatchResponse> {
    const body = { market: marketId, asset_id: tokenId };
    const path = "/cancel-market-orders";

    try {
      const res = await request(
        apiUrl,
        "DELETE",
        path,
        headers("DELETE", path, body),
        cancelResponseSchema,
        log,
        body,
      );
      // Market-level cancel: separate orders that were already gone (filled/
      // cancelled concurrently) from genuine rejections. The former is routine —
      // a fill race between our tick cancel and an incoming taker is expected.
      const alreadyGone: string[] = [];
      const trueFailures: string[] = [];
      for (const [orderId, reason] of Object.entries(res.not_canceled)) {
        const r = (reason ?? "").toLowerCase();
        if (r.includes("already canceled") || r.includes("matched") || r.includes("can't be found")) {
          alreadyGone.push(orderId);
        } else {
          trueFailures.push(orderId);
        }
      }
      if (alreadyGone.length > 0) {
        log.debug(
          { count: alreadyGone.length, marketId },
          "Market cancel: some orders already gone (filled or cancelled) — normal fill race",
        );
      }
      if (trueFailures.length > 0) {
        const failureDetails = Object.fromEntries(trueFailures.map((id) => [id, res.not_canceled[id]]));
        log.warn({ not_canceled: failureDetails, marketId }, "Some orders genuinely rejected during market cancel");
      }
      return { cancelled: alreadyGone, failed: trueFailures };
    } catch (error: unknown) {
      log.error({ err: error, marketId, tokenId }, "Cancel market orders failed");
      return { cancelled: [], failed: [] };
    }
  }

  // ── cancel all ────────────────────────────────────────────────

  async function cancelAll(): Promise<CancelBatchResponse> {
    const path = "/cancel-all";

    const res = await fetch(`${apiUrl}${path}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...headers("DELETE", path) },
    });
    const rawJson: unknown = await res.json();

    if (!res.ok) {
      throw new Error(`DELETE ${path} failed (${res.status.toString()}): ${JSON.stringify(rawJson)}`);
    }

    const parsed = cancelResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      log.warn({ raw: rawJson, issues: parsed.error.issues }, "Cancel all response failed schema validation");
      return { cancelled: [], failed: [] };
    }

    const failedIds = Object.keys(parsed.data.not_canceled);
    if (failedIds.length > 0) {
      log.warn({ not_canceled: parsed.data.not_canceled }, "Some orders rejected during cancel-all");
    }
    return { cancelled: [], failed: failedIds };
  }

  // ── read ──────────────────────────────────────────────────────

  async function getOrderbook(tokenId: TokenId): Promise<Orderbook> {
    // Use POST /books instead of GET /book.
    // The GET endpoint is aggressively CDN-cached and frequently returns stale
    // or incomplete (raw single-token) data. The POST endpoint bypasses CDN
    // caching entirely and always returns the full MERGED order book — the same
    // data the Polymarket website uses.
    const path = `/books`;
    const url = `${apiUrl}${path}`;
    const body = JSON.stringify([{ token_id: tokenId }]);

    log.debug({ method: "POST", path, body }, "HTTP → request");

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

    if (!res.ok) {
      const text = await res.text();
      log.warn({ method: "POST", path, status: res.status, responseBody: text }, "HTTP ← error response");
      throw new Error(`POST ${path} failed (${res.status.toString()}): ${text}`);
    }

    const json: unknown = await res.json();
    log.debug({ method: "POST", path, status: res.status, body: json }, "HTTP ← response");
    const books = orderbookBatchSchema.parse(json);

    if (books.length === 0) {
      throw new Error(`POST ${path} returned empty array for token ${tokenId}`);
    }

    const book = books[0]!;

    // The CLOB API returns bids in ASCENDING order (worst→best) and asks in
    // DESCENDING order (worst→best). Downstream code expects bids[0] = best
    // bid (highest) and asks[0] = best ask (lowest), so sort them here.
    const sortedBids = [...book.bids].sort((a, b) => b.price - a.price);
    const sortedAsks = [...book.asks].sort((a, b) => a.price - b.price);

    return {
      marketId: book.asset_id,
      tokenId,
      bids: sortedBids,
      asks: sortedAsks,
      timestamp: new Date(),
    };
  }

  async function getMidpoint(tokenId: TokenId): Promise<number> {
    const path = `/midpoint?token_id=${tokenId}`;
    return request(apiUrl, "GET", path, headers("GET", path), midpointSchema, log);
  }

  // ── open orders ─────────────────────────────────────────────

  async function getOpenOrders(): Promise<ReadonlyArray<OpenOrder>> {
    // /data/orders is cursor-paginated: { data: OpenOrder[], next_cursor: string }
    // Paginate until next_cursor === END_CURSOR ("LTE=").
    //
    // IMPORTANT: HMAC is always signed with the base path only — query params
    // are appended to the fetch URL but excluded from the signature, matching
    // the official Polymarket clob-client behaviour.
    const SIGNED_PATH = "/data/orders";
    const END_CURSOR = "LTE=";
    const allOrders: OpenOrder[] = [];
    let cursor = "MA=="; // INITIAL_CURSOR

    while (cursor !== END_CURSOR) {
      const fetchPath = `${SIGNED_PATH}?next_cursor=${cursor}`;
      const page = await request(
        apiUrl,
        "GET",
        fetchPath,
        headers("GET", SIGNED_PATH), // sign base path, not the query string
        openOrdersPageSchema,
        log,
      );
      allOrders.push(...page.data);
      cursor = page.next_cursor;
    }

    return allOrders;
  }

  // ── recent trades ──────────────────────────────────────────

  async function getRecentTrades(): Promise<ReadonlyArray<Trade>> {
    const path = "/data/trades";
    return request(apiUrl, "GET", path, headers("GET", path), z.array(tradeSchema), log);
  }

  // ── per-wallet earnings ─────────────────────────────────────

  async function fetchUserEarnings(date: string): Promise<ReadonlyArray<UserMarketEarning>> {
    // GET /rewards/user/markets?date=YYYY-MM-DD
    // Requires L2 auth headers — signed against the base path without query string.
    const SIGNED_PATH = "/rewards/user/markets";
    const END_CURSOR = "LTE=";
    const allEarnings: UserMarketEarning[] = [];
    let cursor: string | undefined;

    try {
      do {
        const params = new URLSearchParams({ date, page_size: "500" });
        if (cursor !== undefined) params.set("next_cursor", cursor);
        const fetchPath = `${SIGNED_PATH}?${params.toString()}`;

        // Build headers with the rewards address (proxy in Safe mode, EOA otherwise).
        // Rewards are credited to the proxy address — using the EOA would return
        // empty results even if the request succeeds.
        const rewardsHeaders = buildL2Headers(rewardsAddress, credentials, signatureType, "GET", SIGNED_PATH);
        const res = await fetch(`${apiUrl}${fetchPath}`, {
          headers: { "Content-Type": "application/json", ...rewardsHeaders },
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "(unreadable)");
          log.warn(
            { status: res.status, date, body },
            "fetchUserEarnings: non-OK response from /rewards/user/markets",
          );
          return allEarnings;
        }

        const page = userRewardsMarketsPageSchema.safeParse(await res.json());
        if (!page.success) {
          log.warn({ date, issues: page.error.issues }, "fetchUserEarnings: schema mismatch");
          return allEarnings;
        }

        for (const item of page.data.data) {
          const parsed = userRewardsMarketSchema.safeParse(item);
          if (parsed.success) {
            allEarnings.push(parsed.data);
          }
        }

        cursor = page.data.next_cursor === END_CURSOR ? undefined : page.data.next_cursor;
      } while (cursor !== undefined);
    } catch (err: unknown) {
      log.error({ err, date }, "fetchUserEarnings: request failed");
    }

    return allEarnings;
  }

  // ── market metadata ─────────────────────────────────────────

  /**
   * Walk an error's cause chain and return the first useful detail string.
   *
   * Node's built-in fetch() (undici) produces a chain like:
   *   TypeError("fetch failed")
   *     .cause = UndiciError { message: "", code: "UND_ERR_CONNECT_TIMEOUT", … }
   *
   * Undici timeout/connection errors intentionally leave `message` empty and
   * put the detail in `code`. We check both `message` and `code` at every
   * level so we surface whichever is non-empty first.
   */
  function extractCauseMessage(err: unknown): string | undefined {
    let node: unknown = err instanceof Error ? err.cause : undefined;
    while (node != null) {
      if (node instanceof Error && node.message.length > 0) return node.message;
      // undici errors store their detail in a `code` property (e.g. UND_ERR_CONNECT_TIMEOUT)
      if (node !== null && typeof node === "object" && "code" in node) {
        const code = String((node as Record<string, unknown>)["code"]);
        if (code.length > 0) return code;
      }
      node = node instanceof Error ? node.cause : undefined;
    }
    return undefined;
  }

  async function getMarket(
    conditionId: string,
  ): Promise<{ ok: true; market: ClobMarket } | { ok: false; error: string }> {
    try {
      const path = `/markets/${conditionId}`;
      const response = await fetch(`${apiUrl}${path}`, {
        headers: headers("GET", path),
      });
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status.toString()}` };
      }
      const result = clobMarketSchema.safeParse(await response.json());
      if (!result.success) {
        // Surface the first failing field so devs can spot schema drift quickly.
        const issue = result.error.issues[0];
        const field = issue?.path.join(".") ?? "?";
        const msg = issue?.message ?? "validation error";
        return { ok: false, error: `schema: ${field} — ${msg}` };
      }
      return { ok: true, market: result.data };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      // Node's fetch() wraps network errors as TypeError("fetch failed") with
      // the real reason (ECONNREFUSED, ETIMEDOUT, etc.) in err.cause.
      // Surface it so the dashboard shows "fetch failed (ECONNREFUSED)" instead
      // of just "fetch failed".
      // Node's fetch() wraps network errors as TypeError("fetch failed", { cause: <SystemError> }).
      // Walk the cause chain to find the first non-empty message — the real error
      // (ECONNREFUSED, ETIMEDOUT, …) can be several levels deep.
      const causeDetail = extractCauseMessage(err);
      return { ok: false, error: causeDetail !== undefined ? `${msg} (${causeDetail})` : msg };
    }
  }

  return {
    credentials,
    postOrder,
    postOrders,
    cancelOrder,
    cancelOrders,
    cancelMarketOrders,
    cancelAll,
    getOrderbook,
    getMidpoint,
    getOpenOrders,
    getRecentTrades,
    getMarket,
    fetchUserEarnings,
  };
}
