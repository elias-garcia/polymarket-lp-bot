/**
 * Fill-handler tests — MINED-only, four-case identification.
 *
 * The fill-handler attributes WS trade events to the bot via:
 *   1. Bot's resting maker (orderId in placedOrders)
 *   2. Bot's taker order (taker_order_id in placedOrders)
 *   3. External taker from same wallet (msg.owner === ourUuid)
 *   4. External maker from same wallet (any m.owner === ourUuid; outcome rule)
 *
 * Side and tokenId for our maker fills come from `placedOrders` because the
 * WS event's maker_orders entries don't carry a `side` field. For takers we
 * use `placedOrders` too, so the recorded side survives any later cancel.
 *
 * Ourorders are advertised via the `order:placed` bus event — same primitive
 * the unwind engine emits for FAK SELLs (closing the dump-detection gap).
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents } from "../../src/domain/events";
import { createFillHandlerEngine } from "../../src/engines/fill-handler-engine";
import { createStateStore } from "../../src/core/state";
import type { Config } from "../../src/domain/config";
import type { OrderId } from "../../src/domain/order";
import type { MarketId, TokenId } from "../../src/domain/market";

// ─── Fixtures ────────────────────────────────────────────────────────────

const MARKET_ID = "0xmarket_a";
const YES_TOKEN_ID = "tok_yes";
const NO_TOKEN_ID = "tok_no";
const OUR_UUID = "uuid-us";
const SOMEONE_ELSE = "uuid-other";

const CONFIG = { tickIntervalMs: 1000 } as unknown as Config;

function makeMarketConfig() {
  return {
    marketId: MARKET_ID,
    yesTokenId: YES_TOKEN_ID,
    noTokenId: NO_TOKEN_ID,
    negRisk: false,
    title: "Test market",
    tickSize: 0.01,
    minOrderSize: 1,
    clobMinOrderSize: 5,
    rewardsMaxSpread: 0.05,
    ratePerDay: 100,
    competitiveness: 1,
    rewardScore: 100,
    maxPosition: 10000,
    eventStartTime: null,
    eventSlug: null,
    volume24h: 1000,
    bidVol12h: 0,
    depthBidUsdc: 1000,
    depthAskUsdc: 1000,
    queueAheadUsdc: 0,
    fillRisk: 0,
    shieldUsdc: 100,
    marketShareFactor: 1,
    expectedDailyReward: 100,
    expectedFillsPerDay: 0,
    dumpCostPerDay: 0,
    feeCostPerDay: 0,
    compositeScore: 100,
    makerFeeRate: 0,
    allocatedCapital: 0,
  };
}

function buildInitialState() {
  return {
    markets: {},
    marketConfigs: { [MARKET_ID]: makeMarketConfig() },
    openPositions: {},
  } as unknown as Parameters<typeof createStateStore>[2];
}

function makeWsAdapter() {
  let handler: ((msg: unknown) => void) | undefined;
  return {
    connect: vi.fn(async (_auth: unknown, h: (msg: unknown) => void) => {
      handler = h;
    }),
    disconnect: vi.fn(async () => {}),
    subscribeMarkets: vi.fn(async () => {}),
    deliver: (msg: unknown): void => {
      if (handler !== undefined) handler(msg);
    },
  };
}

function makeLog() {
  const log = {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    flush: vi.fn(async () => {}),
    child: () => log,
  };
  return log as unknown as Parameters<typeof createFillHandlerEngine>[0]["log"];
}

type OpenOrderSeed = Readonly<{ id: string; market: string; tokenId: string; side: "BUY" | "SELL" }>;

function setupEngine(opts: { rehydrate?: ReadonlyArray<OpenOrderSeed>; rehydrateError?: Error } = {}) {
  const bus = new EventEmitter<BotEvents>();
  const store = createStateStore(bus, CONFIG, buildInitialState());
  const log = makeLog();
  const ws = makeWsAdapter();
  const notifier = { notify: vi.fn(async () => {}) };

  const getOpenOrders = vi.fn(async () => {
    if (opts.rehydrateError !== undefined) throw opts.rehydrateError;
    return (opts.rehydrate ?? []) as unknown as ReadonlyArray<{
      id: string; market: string; tokenId: string; side: "BUY" | "SELL";
      originalSize: number; sizeMatched: number; price: number; orderType: string; createdAt: number;
    }>;
  });
  const clobAdapter = { getOpenOrders } as unknown as Parameters<typeof createFillHandlerEngine>[0]["clobAdapter"];

  const fillHandler = createFillHandlerEngine({
    bus,
    store,
    wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
    auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
    clobAdapter,
    notifier: notifier as unknown as Parameters<typeof createFillHandlerEngine>[0]["notifier"],
    log,
  });

  /** Helper: tell the fill-handler about a placed order, the way the bus does in production. */
  function placeOrder(orderId: string, side: "BUY" | "SELL", tokenId: string): void {
    bus.emit("order:placed", {
      orderId: orderId as OrderId,
      marketId: MARKET_ID as MarketId,
      tokenId: tokenId as TokenId,
      side,
      price: 0,
      size: 0,
      layer: 0,
      timestamp: new Date(),
    });
  }

  return { bus, store, ws, fillHandler, notifier, placeOrder, getOpenOrders };
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("fill-handler — MINED-only, placedOrders-based identification", () => {
  it("case 1 — bot's resting BUY YES is hit: side/tokenId from placedOrders, price+size from our maker entry", async () => {
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_yes", "BUY", YES_TOKEN_ID);

    const opened = vi.fn();
    const tripped = vi.fn();
    bus.on("position:opened", opened);
    bus.on("market:fill-tripped", tripped);

    // Someone (taker) sold YES @ 0.40 against our resting BUY YES.
    // From the taker's perspective: side=SELL, asset_id=yesTokenId, owner=their UUID.
    // Our maker entry sits in maker_orders with order_id matching what we placed.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t1", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 100, price: 0.40,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_external",
      transaction_hash: "0xtx", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.40 },
      ],
    });

    expect(opened).toHaveBeenCalledOnce();
    expect(tripped).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(e.tokenId).toBe(YES_TOKEN_ID);            // from placedOrders, not msg.asset_id
    expect(e.size).toBe(100);
    expect(e.price).toBeCloseTo(0.40, 6);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);

    await fillHandler.stop();
  });

  it("case 1 — negRisk complementary: BUY NO taker hits our BUY YES, we still record BUY YES @ our maker price", async () => {
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_yes", "BUY", YES_TOKEN_ID);

    const opened = vi.fn();
    bus.on("position:opened", opened);

    // The reproducer of yesterday's bug: msg.side=BUY (taker BUY NO), msg.asset_id=NO,
    // msg.price=0.74. Wrong code recorded BUY 5.22 NO @ 0.74.
    // Right code uses our maker entry: BUY YES at 0.26.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t2", status: "MINED",
      market: MARKET_ID, asset_id: NO_TOKEN_ID, outcome: "NO",
      side: "BUY", size: 5.22, price: 0.74,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xother_taker",
      transaction_hash: "0xneg_risk_tx", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 5.22, outcome: "YES", owner: OUR_UUID, price: 0.26 },
      ],
    });

    expect(opened).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(e.tokenId).toBe(YES_TOKEN_ID);            // ours, not noTokenId
    expect(e.price).toBeCloseTo(0.26, 6);            // our maker price, not 0.74
    expect(e.size).toBe(5.22);

    await fillHandler.stop();
  });

  it("case 1 — passive ASK SELL fill: side from placedOrders, emits position:dumped + lp:dump-completed", async () => {
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_passive_sell", "SELL", YES_TOKEN_ID);

    // Seed a position so spread-cost has a basis.
    bus.emit("position:opened", {
      marketId: MARKET_ID as MarketId,
      tokenId: YES_TOKEN_ID as TokenId,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 100, price: 0.40, timestamp: new Date(),
    });

    const dumped = vi.fn();
    const completed = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);

    // Someone (taker) bought YES @ 0.45 from our passive ASK.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t3", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "BUY", size: 60, price: 0.45,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_buyer",
      transaction_hash: "0xpassive_drain", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_passive_sell", asset_id: YES_TOKEN_ID, matched_amount: 60, outcome: "YES", owner: OUR_UUID, price: 0.45 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    const c = completed.mock.calls[0]![0] as BotEvents["lp:dump-completed"][0];
    expect(c.dumpPrice).toBeCloseTo(0.45, 6);
    expect(c.size).toBe(60);
    // entry 0.40, dump 0.45 → favorable, spreadCost clamps to 0.
    expect(c.spreadCost).toBe(0);
    // 100 - 60 left.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(40);

    await fillHandler.stop();
  });

  it("case 2 — bot's FAK SELL (taker): vw-avg price across maker_orders, side from placedOrders", async () => {
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_fak", "SELL", YES_TOKEN_ID);

    bus.emit("position:opened", {
      marketId: MARKET_ID as MarketId, tokenId: YES_TOKEN_ID as TokenId,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 200, price: 0.50, timestamp: new Date(),
    });

    const completed = vi.fn();
    bus.on("lp:dump-completed", completed);

    // FAK SELL hit two bid levels: 100 @ 0.42 + 50 @ 0.40 = 150 tokens.
    // vw-avg = (42 + 20) / 150 = 0.4133...
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t4", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 150, price: 0.41,                     // top-level price NOT used
      owner: OUR_UUID, trade_owner: OUR_UUID,                   // we initiated — taker is us
      taker_order_id: "0xour_fak",
      transaction_hash: "0xfak", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xother_bid_a", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: SOMEONE_ELSE, price: 0.42 },
        { order_id: "0xother_bid_b", asset_id: YES_TOKEN_ID, matched_amount:  50, outcome: "YES", owner: SOMEONE_ELSE, price: 0.40 },
      ],
    });

    expect(completed).toHaveBeenCalledOnce();
    const c = completed.mock.calls[0]![0] as BotEvents["lp:dump-completed"][0];
    expect(c.size).toBe(150);
    expect(c.dumpPrice).toBeCloseTo(0.41333333, 5);  // ← vw-avg, not msg.price
    // entry 0.50, vw-avg dump 0.4133 → spreadCost = (0.50 - 0.4133) * 150 ≈ 13.0
    expect(c.spreadCost).toBeCloseTo(13.0, 1);

    await fillHandler.stop();
  });

  it("case 3 — external taker (manual UI sell): caches ourUuid from prior maker fill, then routes external", async () => {
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_yes", "BUY", YES_TOKEN_ID);

    // First event: a known maker fill — bootstraps ourUuid = OUR_UUID.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t5a", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 50, price: 0.40,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xex_taker",
      transaction_hash: "0xseed", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 50, outcome: "YES", owner: OUR_UUID, price: 0.40 },
      ],
    });

    const dumped = vi.fn();
    const completed = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);

    // Now a manual UI sell: ourUuid in trade_owner+owner but taker_order_id not in placedOrders.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t5b", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 50, price: 0.42,
      owner: OUR_UUID, trade_owner: OUR_UUID,
      taker_order_id: "0xmanual_ui_order",
      transaction_hash: "0xmanual", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xother_bid", asset_id: YES_TOKEN_ID, matched_amount: 50, outcome: "YES", owner: SOMEONE_ELSE, price: 0.42 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    const c = completed.mock.calls[0]![0] as BotEvents["lp:dump-completed"][0];
    expect(c.dumpPrice).toBeCloseTo(0.42, 6);
    expect(c.size).toBe(50);
    expect(c.tokenId).toBe(YES_TOKEN_ID);

    await fillHandler.stop();
  });

  it("dedup — same MINED tradeId delivered twice produces only one fill", async () => {
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_yes", "BUY", YES_TOKEN_ID);

    const opened = vi.fn();
    bus.on("position:opened", opened);

    const payload = {
      event_type: "trade" as const, type: "TRADE" as const, id: "t6", status: "MINED" as const,
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL" as const, size: 100, price: 0.40,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker",
      transaction_hash: "0xdup", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.40 },
      ],
    };

    ws.deliver(payload);
    ws.deliver(payload);   // duplicate (e.g., reconnect replay)

    expect(opened).toHaveBeenCalledOnce();
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);

    await fillHandler.stop();
  });

  it("non-MINED statuses (MATCHED, CONFIRMED, FAILED, RETRYING) are silently dropped", async () => {
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_yes", "BUY", YES_TOKEN_ID);

    const opened = vi.fn();
    const dumped = vi.fn();
    const filled = vi.fn();
    bus.on("position:opened", opened);
    bus.on("position:dumped", dumped);
    bus.on("order:filled", filled);

    for (const status of ["MATCHED", "CONFIRMED", "FAILED", "RETRYING"]) {
      ws.deliver({
        event_type: "trade", type: "TRADE", id: `t-${status}`, status,
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 100, price: 0.40,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xt", transaction_hash: "0xignored",
        timestamp: String(Date.now()),
        maker_orders: [
          { order_id: "0xour_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.40 },
        ],
      });
    }

    expect(opened).not.toHaveBeenCalled();
    expect(dumped).not.toHaveBeenCalled();
    expect(filled).not.toHaveBeenCalled();

    await fillHandler.stop();
  });

  it("not ours — neither makers nor taker matched, ourUuid not yet cached: skip silently", async () => {
    const { bus, ws, fillHandler } = setupEngine();
    await fillHandler.start();
    // No placeOrder — bot has placed nothing yet.

    const filled = vi.fn();
    bus.on("order:filled", filled);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t7", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "BUY", size: 10, price: 0.30,
      owner: "uuid-some-stranger", trade_owner: "uuid-some-stranger",
      taker_order_id: "0xstranger",
      transaction_hash: "0xstranger_tx", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xstranger_maker", asset_id: YES_TOKEN_ID, matched_amount: 10, outcome: "YES", owner: "uuid-other-stranger", price: 0.30 },
      ],
    });

    expect(filled).not.toHaveBeenCalled();

    await fillHandler.stop();
  });
});
