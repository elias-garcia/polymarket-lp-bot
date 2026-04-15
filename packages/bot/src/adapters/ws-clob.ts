import { z } from "zod";
import type { TokenId, MarketId } from "../domain/market";
import type { ApiConfig } from "../domain/config";
import type { L2Credentials } from "./http-clob";
import type { LogAdapter } from "../domain/log";
import { createManagedConnection, type ManagedConnection } from "../utils/ws";

// ─── Market Channel Schemas ──────────────────────────────────────

const bookLevelSchema = z.object({
  price: z.string().transform(Number),
  size: z.string().transform(Number),
});

const bookMessageSchema = z.object({
  event_type: z.literal("book"),
  asset_id: z.string(),
  market: z.string(),
  timestamp: z.string(),
  hash: z.string(),
  bids: z.array(bookLevelSchema),
  asks: z.array(bookLevelSchema),
});

const priceChangeItemSchema = z.object({
  asset_id: z.string(),
  price: z.string().transform(Number),
  side: z.enum(["BUY", "SELL"]),
  size: z.string().transform(Number),
  hash: z.string().optional(),
  best_bid: z.string().transform(Number).optional(),
  best_ask: z.string().transform(Number).optional(),
});

const priceChangeSchema = z.object({
  event_type: z.literal("price_change"),
  market: z.string(),
  timestamp: z.string(),
  price_changes: z.array(priceChangeItemSchema),
});

const lastTradePriceSchema = z.object({
  event_type: z.literal("last_trade_price"),
  asset_id: z.string(),
  market: z.string(),
  price: z.string().transform(Number),
  size: z.string().transform(Number).optional(),
  side: z.enum(["BUY", "SELL"]),
  timestamp: z.string(),
});

const tickSizeChangeSchema = z.object({
  event_type: z.literal("tick_size_change"),
  asset_id: z.string(),
  market: z.string(),
  old_tick_size: z.string().transform(Number),
  new_tick_size: z.string().transform(Number),
});

const bestBidAskSchema = z.object({
  event_type: z.literal("best_bid_ask"),
  asset_id: z.string(),
  market: z.string(),
  best_bid: z.string().transform(Number),
  best_ask: z.string().transform(Number),
  spread: z.string().transform(Number),
  timestamp: z.string(),
});

const singleMarketMessageSchema = z.discriminatedUnion("event_type", [
  bookMessageSchema,
  priceChangeSchema,
  lastTradePriceSchema,
  tickSizeChangeSchema,
  bestBidAskSchema,
]);

const KNOWN_MARKET_EVENT_TYPES: ReadonlySet<string> = new Set([
  "book",
  "price_change",
  "last_trade_price",
  "tick_size_change",
  "best_bid_ask",
]);

/** Event types the API sends that we intentionally ignore — no log needed. */
const IGNORED_MARKET_EVENT_TYPES: ReadonlySet<string> = new Set([
  "new_market",
]);

/** Extract event_type from a raw item without validating the rest. */
const eventTypeSchema = z.object({ event_type: z.string() });

/** Polymarket WS may send a single object or a batched array. Normalise to array. */
const rawItemsSchema = z.union([
  z.record(z.unknown()).transform((obj) => [obj]),
  z.array(z.record(z.unknown())),
]);

// ─── User Channel Schemas ────────────────────────────────────────

const userOrderSchema = z.object({
  event_type: z.literal("order"),
  id: z.string(),
  asset_id: z.string(),
  market: z.string(),
  side: z.enum(["BUY", "SELL"]),
  type: z.enum(["PLACEMENT", "UPDATE", "CANCELLATION"]),
  original_size: z.string().transform(Number),
  size_matched: z.string().transform(Number),
  price: z.string().transform(Number),
  status: z.string().optional(),
  order_type: z.enum(["GTC", "GTD", "FOK"]).optional(),
  timestamp: z.string(),
});

/**
 * Each entry in maker_orders represents one of our resting orders matched
 * by the incoming taker. A single taker order can sweep multiple maker
 * orders, so this is an array of objects.
 *
 * Ref: https://docs.polymarket.com/developers/CLOB/websocket/user-channel
 */
const makerOrderSchema = z.object({
  order_id: z.string(),
  asset_id: z.string(),
  matched_amount: z.string().transform(Number),
  outcome: z.string(),
  owner: z.string(),
  price: z.string().transform(Number),
});

/**
 * Polymarket user WS sends trade events with `type: "TRADE"` (not `event_type: "trade"`).
 * We parse the wire format as-is and then normalise the output to add
 * `event_type: "trade"` so that downstream consumers (fill-handler-engine)
 * can discriminate on a single consistent key.
 */
const userTradeSchema = z
  .object({
    type: z.literal("TRADE"),   // actual wire field — NOT event_type
    /** Unique trade ID. One trade message per status transition — only act on MATCHED. */
    id: z.string(),
    taker_order_id: z.string(),
    asset_id: z.string(),
    market: z.string(),
    side: z.enum(["BUY", "SELL"]),
    size: z.string().transform(Number),
    price: z.string().transform(Number),
    /**
     * MATCHED  — trade matched, sent to executor (the only status we act on).
     * MINED    — observed on-chain, pre-finality.
     * CONFIRMED — achieved finality (terminal success).
     * RETRYING — transaction failed, operator resubmitting.
     * FAILED   — permanently failed (terminal failure).
     */
    status: z.enum(["MATCHED", "MINED", "CONFIRMED", "RETRYING", "FAILED"]),
    timestamp: z.string(),
    transaction_hash: z.string().optional(),
    maker_orders: z.array(makerOrderSchema).optional(),
  })
  .transform((raw) => ({
    ...raw,
    // Normalise to the shared discriminant key used by order events and
    // by fill-handler-engine's message.event_type === "trade" check.
    event_type: "trade" as const,
  }));

// z.union (not discriminatedUnion) because order events use `event_type`
// as the discriminant key while trade events use `type` on the wire.
const userMessageSchema = z.union([
  userOrderSchema,
  userTradeSchema,
]);

// ─── Exported Types (inferred from schemas) ──────────────────────

export type MarketMessage = z.output<typeof singleMarketMessageSchema>;
export type UserMessage = z.output<typeof userMessageSchema>;

export type MarketMessageHandler = (msg: MarketMessage) => void;
export type UserMessageHandler = (msg: UserMessage) => void;

// ─── WsClobMarketAdapter ─────────────────────────────────────────────

export type WsClobMarketAdapter = {
  /** Connect and send the initial subscription with all provided token IDs. */
  connect(
    initialTokenIds: ReadonlyArray<TokenId>,
    onMessage: MarketMessageHandler,
  ): Promise<void>;
  disconnect(): void;
  /** Dynamically add a token after the initial subscription. */
  subscribe(tokenId: TokenId): void;
  unsubscribe(tokenId: TokenId): void;
  isConnected(): boolean;
  getSubscribedTokens(): ReadonlySet<TokenId>;
};

export type WsClobMarketAdapterDeps = {
  apiConfig: ApiConfig;
  log: LogAdapter;
};

export function createWsClobMarketAdapter({
  apiConfig,
  log,
}: WsClobMarketAdapterDeps): WsClobMarketAdapter {
  const subscribedTokens: Set<TokenId> = new Set();
  let conn: ManagedConnection | null = null;

  /**
   * Send the initial `type: "market"` subscription with all tracked tokens.
   * This MUST be the first message after connecting / reconnecting —
   * subsequent additions use `operation: "subscribe"` instead.
   */
  function sendInitialSubscription(): void {
    if (conn === null || subscribedTokens.size === 0) {
      return;
    }
    conn.send({
      assets_ids: [...subscribedTokens],
      type: "market",
      custom_feature_enabled: true,
    });
    log.info({ tokenCount: subscribedTokens.size }, "Sent initial market subscription");
  }

  return {
    async connect(initialTokenIds, onMessage) {
      // Track all initial tokens before connecting so they're available on reconnect.
      for (const tokenId of initialTokenIds) {
        subscribedTokens.add(tokenId);
      }

      conn = createManagedConnection({
        url: `${apiConfig.wsUrl}/market`,
        label: "market",
        log,
        onReconnect: () => {
          // After reconnect, resend the initial `type: "market"` subscription
          // with all tokens — same as first connect.
          sendInitialSubscription();
        },
        onMessage: (data) => {
          const rawResult = rawItemsSchema.safeParse(data);

          if (!rawResult.success) {
            log.warn(
              { error: rawResult.error.message, raw: data },
              "Unparseable market WS payload",
            );
            return;
          }

          for (const item of rawResult.data) {
            const probe = eventTypeSchema.safeParse(item);

            if (!probe.success) {
              log.warn({ item }, "Market WS item missing event_type");
              continue;
            }

            const { event_type } = probe.data;

            if (!KNOWN_MARKET_EVENT_TYPES.has(event_type)) {
              if (!IGNORED_MARKET_EVENT_TYPES.has(event_type)) {
                log.debug({ event_type }, "Skipping unknown market event type");
              }
              continue;
            }

            const parsed = singleMarketMessageSchema.safeParse(item);

            if (!parsed.success) {
              log.error(
                { event_type, error: parsed.error.message, item },
                "Failed to parse known market event — possible schema mismatch",
              );
              continue;
            }

            onMessage(parsed.data);
          }
        },
      });
      await conn.open();

      // Send the initial subscription immediately after the socket opens.
      sendInitialSubscription();
    },

    disconnect() {
      if (conn !== null) {
        conn.close();
        subscribedTokens.clear();
        log.info({}, "Market WS closed");
      }
    },

    subscribe(tokenId) {
      if (conn && !subscribedTokens.has(tokenId)) {
        subscribedTokens.add(tokenId);
        // Dynamic addition uses `operation`, not `type`.
        conn.send({
          assets_ids: [tokenId],
          operation: "subscribe",
          custom_feature_enabled: true,
        });
        log.info({ tokenId }, "Subscribed to market token (dynamic)");
      }
    },

    unsubscribe(tokenId) {
      if (conn && subscribedTokens.delete(tokenId)) {
        conn.send({ assets_ids: [tokenId], operation: "unsubscribe" });
        log.info({ tokenId }, "Unsubscribed from market token");
      }
    },

    isConnected: () => conn !== null && conn.isOpen(),

    getSubscribedTokens: () => subscribedTokens,
  };
}

// ─── WsClobUserAdapter ───────────────────────────────────────────────

export type WsClobUserAuth = Readonly<{
  credentials: L2Credentials;
  markets: MarketId[];
}>;

export type WsClobUserAdapter = {
  connect(auth: WsClobUserAuth, onMessage: UserMessageHandler): Promise<void>;
  disconnect(): void;
  isConnected(): boolean;
  /**
   * Subscribe to additional market IDs.
   * The Polymarket user WS does NOT support incremental subscriptions —
   * sending a second `type: "user"` message triggers "INVALID OPERATION".
   * Instead, this tears down the existing connection and reconnects with
   * the full updated market set. Already-subscribed markets are skipped.
   */
  addMarkets(marketIds: MarketId[]): Promise<void>;
};

export type WsClobUserAdapterDeps = {
  apiConfig: ApiConfig;
  log: LogAdapter;
};

export function createWsClobUserAdapter({
  apiConfig,
  log,
}: WsClobUserAdapterDeps): WsClobUserAdapter {
  let conn: ManagedConnection | null = null;
  let savedCredentials: L2Credentials | null = null;
  let savedOnMessage: UserMessageHandler | null = null;
  const subscribedMarkets = new Set<MarketId>();

  const buildAuthPayload = (markets: MarketId[]): Record<string, unknown> => ({
    auth: {
      apiKey: savedCredentials?.key,
      secret: savedCredentials?.secret,
      passphrase: savedCredentials?.passphrase,
    },
    markets,
    type: "user",
  });

  const sendAuth = (): void => {
    conn?.send(buildAuthPayload([...subscribedMarkets]));
  };

  /** Build the onMessage wrapper that logs pre-Zod and feeds into the handler. */
  const buildOnMessage = (handler: UserMessageHandler) => (data: unknown): void => {
    // ── Diagnostic: log every incoming message type BEFORE Zod ──
    // NOTE: order events use `event_type` but trade events use `type` on the wire.
    const raw_ = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
    const rawEventType = raw_?.["event_type"];  // present on order events
    const rawType      = raw_?.["type"];        // "TRADE" on trade events

    if (rawType === "TRADE") {
      log.info({ raw: data }, "User WS: raw trade event received (pre-Zod)");
    } else if (rawEventType !== "order") {
      log.debug({ rawEventType, rawType, raw: data }, "User WS: non-trade/order event");
    }

    const result = userMessageSchema.safeParse(data);
    if (result.success) {
      handler(result.data);
    } else {
      log.warn(
        { error: result.error.message, rawEventType, rawType, raw: data },
        "User WS: message failed Zod validation",
      );
    }
  };

  /** Create a fresh managed connection, store in `conn`, open it, and send auth. */
  const openConnection = async (handler: UserMessageHandler): Promise<void> => {
    conn = createManagedConnection({
      url: `${apiConfig.wsUrl}/user`,
      label: "user",
      log,
      onReconnect: () => {
        sendAuth();
        log.info({ marketCount: subscribedMarkets.size }, "Re-authenticated user WS after reconnect");
      },
      onMessage: buildOnMessage(handler),
    });
    await conn.open();
    sendAuth();
  };

  return {
    async connect(auth, onMessage) {
      savedCredentials = auth.credentials;
      savedOnMessage = onMessage;
      for (const m of auth.markets) subscribedMarkets.add(m);

      await openConnection(onMessage);
      log.info(
        { initialMarkets: [...subscribedMarkets], marketCount: subscribedMarkets.size },
        "User WS: connected — sending initial auth",
      );
    },

    async addMarkets(marketIds) {
      const newIds = marketIds.filter((id) => !subscribedMarkets.has(id));
      if (newIds.length === 0) {
        log.debug(
          { requested: marketIds, totalSubscribed: subscribedMarkets.size },
          "User WS: addMarkets called — all already subscribed, skipping",
        );
        return;
      }

      if (savedOnMessage === null || savedCredentials === null) {
        // Not yet connected — queue the new IDs so connect() picks them up.
        for (const id of newIds) subscribedMarkets.add(id);
        log.info(
          { newMarkets: newIds, totalSubscribed: subscribedMarkets.size },
          "User WS: markets queued (not yet connected — will be sent on connect)",
        );
        return;
      }

      // Polymarket user WS does NOT support incremental subscriptions.
      // Close and reconnect with the full market set in a single auth message.
      //
      // IMPORTANT: the new IDs MUST be committed to `subscribedMarkets` BEFORE
      // `openConnection()`, because `openConnection()` calls `sendAuth()` which
      // reads from `subscribedMarkets`. Committing after the reconnect meant
      // the auth payload shipped the OLD market list, so fills on newly added
      // markets were never delivered to the user WS — observed in the wild as
      // a BUY fill with no corresponding dump/SELL (fill-handler never fired).
      //
      // If the reconnect throws, we roll the IDs back so the next addMarkets()
      // call will retry them instead of silently skipping them as already-known.
      log.info(
        { newMarkets: newIds, totalSubscribed: subscribedMarkets.size + newIds.length },
        "User WS: reconnecting to add new markets",
      );
      if (conn !== null) {
        conn.close();
        conn = null;
      }
      for (const id of newIds) subscribedMarkets.add(id);
      try {
        await openConnection(savedOnMessage);
      } catch (err: unknown) {
        for (const id of newIds) subscribedMarkets.delete(id);
        log.error(
          { err, newMarkets: newIds },
          "User WS: reconnect failed — rolling back newly added markets",
        );
        throw err;
      }
      log.info(
        { allMarkets: [...subscribedMarkets], totalSubscribed: subscribedMarkets.size },
        "User WS: reconnected with full market set",
      );
    },

    disconnect() {
      if (conn !== null) {
        conn.close();
        subscribedMarkets.clear();
        log.info({}, "User WS closed");
      }
    },

    isConnected: () => conn !== null && conn.isOpen(),
  };
}
