import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { MarketId } from "../domain/market";
import type { MarketState } from "../domain/state";
import type { StateStore } from "../core/state";
import type { WsClobMarketAdapter, MarketMessage } from "../adapters/ws-clob";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

// ─── Book Types ───────────────────────────────────────────────────

/**
 * Live order book for a single market (YES token only).
 * Bids: Map<price, size> for buy orders — sorted descending by price.
 * Asks: Map<price, size> for sell orders — sorted ascending by price.
 * Updated in-place from WS book snapshots and price_change deltas.
 */
export type BookSide = {
  readonly bids: ReadonlyMap<number, number>;
  readonly asks: ReadonlyMap<number, number>;
};

export type DataFeedEngine = Engine & {
  /**
   * Returns the current live order book for a market, or undefined if no
   * book snapshot has been received yet.
   */
  getBook(marketId: MarketId): BookSide | undefined;
};

/**
 * Data feed engine — stateless translator from WebSocket messages to bus events.
 *
 * Converts WS messages into midpoint:updated events:
 *   - best_bid_ask       → midpoint:updated  (primary source, best bid/ask directly)
 *   - book               → midpoint:updated  (initial snapshot, compute best bid/ask)
 *   - price_change       → midpoint:updated  (via best_bid/best_ask fields)
 *   - last_trade_price   → midpoint:updated  (fallback, trade price as midpoint)
 *
 * No local state — all values are computed inline from each message.
 * Market identification uses the `market` field (condition ID) present on every
 * WS message, which maps directly to our internal marketId.
 */
// ─── Dependencies ─────────────────────────────────────────────────

export type DataFeedEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  wsAdapter: WsClobMarketAdapter;
  log: LogAdapter;
};

export function createDataFeedEngine({
  bus,
  store,
  wsAdapter,
  log,
}: DataFeedEngineDeps): DataFeedEngine {
  // ── Live order books: mutable maps updated from WS, keyed by marketId ──
  // Kept outside the immutable state store to avoid expensive spread-copies
  // on every tick. Only the order manager reads these for placement decisions.
  const marketBooks = new Map<string, { bids: Map<number, number>; asks: Map<number, number> }>();

  function ensureBook(marketId: string): { bids: Map<number, number>; asks: Map<number, number> } {
    let book = marketBooks.get(marketId);
    if (book === undefined) {
      book = { bids: new Map(), asks: new Map() };
      marketBooks.set(marketId, book);
    }
    return book;
  }

  // ── Build a set of YES token IDs we care about ─────────────────
  // Rebuilt from the market configs — initially populated at startup,
  // refreshed dynamically as markets are added/removed.
  function getSubscribedAssets(): ReadonlySet<string> {
    const state = store.getState();
    // Exclude FILL_TRIPPED markets — they are terminal for the session and
    // we don't need trade feed data for them anymore. The config stays in
    // state.marketConfigs for tokenId routing (partial-fill dump, late events).
    return new Set(
      Object.entries(state.marketConfigs)
        .filter(([id]) => state.markets[id]?.phase !== "FILL_TRIPPED")
        .map(([, m]) => m.yesTokenId),
    );
  }

  // Snapshot at startup — used for initial WS subscription and fast filtering
  let subscribedAssets: ReadonlySet<string> = getSubscribedAssets();

  // ─── Message dispatch ─────────────────────────────────────────
  // MarketMessage is a discriminated union — TypeScript narrows
  // the type in each case branch automatically.

  function handleMessage(msg: MarketMessage): void {
    // Filter out events for tokens we didn't subscribe to (e.g. NO tokens).
    if ("asset_id" in msg && !subscribedAssets.has(msg.asset_id)) {
      log.debug(
        { asset_id: (msg as { asset_id: string }).asset_id, event_type: msg.event_type },
        "Skipping event for unsubscribed asset (likely NO token)",
      );
      return;
    }

    switch (msg.event_type) {
      case "best_bid_ask":
        handleBestBidAsk(msg);
        break;
      case "book":
        handleBookSnapshot(msg);
        break;
      case "price_change":
        handlePriceChange(msg);
        break;
      case "last_trade_price":
        handleLastTradePrice(msg);
        break;
      case "tick_size_change":
        handleTickSizeChange(msg);
        break;
    }
  }

  // ─── best_bid_ask — primary midpoint source ───────────────────

  function handleBestBidAsk(
    msg: Extract<MarketMessage, { event_type: "best_bid_ask" }>,
  ): void {
    const market = store.getState().markets[msg.market];
    if (market === undefined) {
      return;
    }

    emitMidpointIfChanged(msg.market, market, msg.best_bid, msg.best_ask, new Date());
  }

  // ─── book — full snapshot, compute best bid/ask inline ────────

  function handleBookSnapshot(msg: Extract<MarketMessage, { event_type: "book" }>): void {
    const market = store.getState().markets[msg.market];
    if (market === undefined) {
      return;
    }

    // Detect whether the book was absent or empty before this snapshot.
    // This happens on the first snapshot after a fresh WS subscription (e.g. a
    // market that was removed then re-added by the scanner). We need to know so
    // we can force-emit midpoint:updated even when the price hasn't changed —
    // lp-spread-engine may have bailed out with "Live book not yet available"
    // and is waiting for any midpoint event to retry.
    const existingBook = marketBooks.get(msg.market);
    const bookWasEmpty = existingBook === undefined
      || (existingBook.bids.size === 0 && existingBook.asks.size === 0);

    // Rebuild the depth maps from scratch on each full snapshot
    const book = ensureBook(msg.market);
    book.bids.clear();
    book.asks.clear();

    let bestBid = 0;
    for (const level of msg.bids) {
      if (level.size > 0) {
        book.bids.set(level.price, level.size);
        if (level.price > bestBid) bestBid = level.price;
      }
    }

    let bestAsk = Infinity;
    for (const level of msg.asks) {
      if (level.size > 0) {
        book.asks.set(level.price, level.size);
        if (level.price < bestAsk) bestAsk = level.price;
      }
    }
    if (bestAsk === Infinity) bestAsk = 0;

    // Force-emit on the first snapshot so lp-spread can retry even if the
    // price is unchanged from the last time this market was active.
    emitMidpointIfChanged(msg.market, market, bestBid, bestAsk, new Date(), bookWasEmpty);
  }

  // ─── price_change — use best_bid/best_ask from the message ────

  function handlePriceChange(
    msg: Extract<MarketMessage, { event_type: "price_change" }>,
  ): void {
    const market = store.getState().markets[msg.market];
    if (market === undefined) {
      return;
    }

    const book = marketBooks.get(msg.market);

    // Use the last best_bid/best_ask across YES-token changes only
    let bestBid: number | undefined;
    let bestAsk: number | undefined;
    for (const change of msg.price_changes) {
      if (!subscribedAssets.has(change.asset_id)) {
        continue;
      }

      // Apply incremental depth update (size=0 means the level was removed)
      if (book !== undefined) {
        if (change.side === "BUY") {
          if (change.size === 0) {
            book.bids.delete(change.price);
          } else {
            book.bids.set(change.price, change.size);
          }
        } else {
          if (change.size === 0) {
            book.asks.delete(change.price);
          } else {
            book.asks.set(change.price, change.size);
          }
        }
      }

      if (change.best_bid !== undefined) {
        bestBid = change.best_bid;
      }
      if (change.best_ask !== undefined) {
        bestAsk = change.best_ask;
      }
    }

    if (bestBid === undefined || bestAsk === undefined) {
      log.info(
        { market: msg.market, bestBid, bestAsk, changeCount: msg.price_changes.length },
        "price_change: missing best_bid or best_ask for YES token — skipping midpoint update",
      );
      return;
    }

    log.info(
      { marketId: msg.market, bestBid, bestAsk, currentMid: market.midpoint },
      "price_change: received best_bid/best_ask",
    );
    emitMidpointIfChanged(msg.market, market, bestBid, bestAsk, new Date());
  }

  // ─── last_trade_price — fallback midpoint ─────────────────────

  function handleLastTradePrice(
    msg: Extract<MarketMessage, { event_type: "last_trade_price" }>,
  ): void {
    const market = store.getState().markets[msg.market];
    if (market === undefined) {
      return;
    }

    // Only use last_trade_price as a bootstrap when we have NO book-derived
    // midpoint yet (midpoint === 0). Once we have real best_bid_ask or book
    // data, trade prices are unreliable — they can be stale and would
    // overwrite the accurate book-derived midpoint, causing inconsistency
    // between the stored midpoint and bestBid/bestAsk.
    if (market.midpoint === 0 && msg.price > 0) {
      bus.emit("midpoint:updated", {
        marketId: msg.market,
        oldPrice: market.midpoint,
        newPrice: msg.price,
        bestBid: 0,
        bestAsk: 0,
        timestamp: new Date(),
      });
    }
  }

  // ─── tick_size_change — update per-market tick size ────────────

  function handleTickSizeChange(
    msg: Extract<MarketMessage, { event_type: "tick_size_change" }>,
  ): void {
    if (msg.new_tick_size > 0 && msg.new_tick_size !== msg.old_tick_size) {
      log.info(
        {
          marketId: msg.market,
          oldTickSize: msg.old_tick_size,
          newTickSize: msg.new_tick_size,
        },
        "Tick size changed",
      );
      bus.emit("tick-size:updated", {
        marketId: msg.market,
        oldTickSize: msg.old_tick_size,
        newTickSize: msg.new_tick_size,
        timestamp: new Date(),
      });
    }
  }

  // ─── Shared helper ────────────────────────────────────────────

  function emitMidpointIfChanged(
    marketId: MarketId,
    market: MarketState,
    bestBid: number,
    bestAsk: number,
    timestamp: Date,
    forceEmit = false,
  ): void {
    if (bestBid <= 0 || bestAsk <= 0) {
      log.info(
        { marketId, bestBid, bestAsk },
        "emitMidpointIfChanged: skipping — bestBid or bestAsk is zero",
      );
      return;
    }

    const mid = (bestBid + bestAsk) / 2;

    // Guard: skip emit only when BOTH the midpoint AND the individual best bid/ask
    // are identical to what state already holds.
    //
    // Original guard was `mid === market.midpoint` alone. That fails silently when
    // bestAsk or bestBid changes without moving the midpoint — e.g. bestAsk drops
    // from 0.61→0.59 while bestBid is already 0.59: the new mid (0.59) equals a
    // previously stored midpoint, so no event fires and market.bestAsk stays stale
    // at 0.61 in state. Downstream engines (lp-spread, order-manager) then compute
    // wrong prices and the cross-spread guard uses the wrong threshold.
    //
    // forceEmit bypasses this guard — used by handleBookSnapshot when a market's
    // book transitions from empty → populated after a fresh WS subscription. In
    // that case lp-spread may have bailed out with "Live book not yet available"
    // while the market was still ACTIVE, and needs this event to retry even if
    // the price hasn't moved.
    if (!forceEmit && mid === market.midpoint && bestBid === market.bestBid && bestAsk === market.bestAsk) {
      log.info(
        { marketId, mid, bestBid, bestAsk },
        "emitMidpointIfChanged: midpoint and best bid/ask unchanged — no event emitted",
      );
      return;
    }

    log.info(
      { marketId, oldMid: market.midpoint, newMid: mid, bestBid, bestAsk },
      "Midpoint updated",
    );
    bus.emit("midpoint:updated", {
      marketId,
      oldPrice: market.midpoint,
      newPrice: mid,
      bestBid,
      bestAsk,
      timestamp,
    });
  }

  // ─── Lifecycle ────────────────────────────────────────────────

  async function connect(): Promise<void> {
    try {
      // Collect all YES token IDs upfront — the initial WS subscription
      // sends them all in a single `type: "market"` message.
      const initialTokenIds = Array.from(getSubscribedAssets());

      await wsAdapter.connect(initialTokenIds, handleMessage);

      log.info({}, "WebSocket connected and subscribed");
    } catch (error: unknown) {
      log.error({ err: error }, "WebSocket connect failed");
    }
  }

  // ─── Hot-add: subscribe new markets when configs refresh ──────

  function handleMarketsRefreshed(): void {
    const newAssets = getSubscribedAssets();

    // Subscribe tokens that weren't in the previous set
    for (const tokenId of newAssets) {
      if (!subscribedAssets.has(tokenId)) {
        log.info({ tokenId }, "Subscribing to new market token");
        wsAdapter.subscribe(tokenId);
      }
    }

    // Unsubscribe tokens that are no longer in the active set
    for (const tokenId of subscribedAssets) {
      if (!newAssets.has(tokenId)) {
        log.info({ tokenId }, "Unsubscribing removed market token");
        wsAdapter.unsubscribe(tokenId);
      }
    }

    // Drop book data for markets no longer actively subscribed
    // (removed configs OR tripped — we don't need live books for either).
    const stateNow = store.getState();
    const activeMarketIds = new Set(
      Object.keys(stateNow.marketConfigs).filter(
        (id) => stateNow.markets[id]?.phase !== "FILL_TRIPPED",
      ),
    );
    for (const marketId of marketBooks.keys()) {
      if (!activeMarketIds.has(marketId)) {
        marketBooks.delete(marketId);
      }
    }

    subscribedAssets = newAssets;
  }

  return {
    async start(): Promise<void> {
      await connect();
      bus.on("markets:refreshed", handleMarketsRefreshed);
      log.info({}, "Data feed engine started");
    },

    stop(): Promise<void> {
      bus.off("markets:refreshed", handleMarketsRefreshed);
      wsAdapter.disconnect();
      marketBooks.clear();
      log.info({}, "Data feed engine stopped");
      return Promise.resolve();
    },

    getBook(marketId: MarketId): BookSide | undefined {
      return marketBooks.get(marketId);
    },
  };
}
