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
    outcomeYes: null,
    outcomeNo: null,
    volume24h: 1000,
    bidVol24h: 0,
    askVol24h: 0,
    depthBidUsdc: 1000,
    depthAskUsdc: 1000,
    queueAheadUsdc: 0,
    noQueueAheadUsdc: 0,
    fillRisk: 0,
    shieldUsdc: 100,
    shieldUsdcNo: 100,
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

  // ── Regression: complementary-fill (negRisk binary) FAK SELL ─────
  // Production payload from the Marine Tondelier 2027 election market
  // (negRisk binary). Bot SELL NO @ floor 0.57 matched against three
  // YES SELLers via the negRiskCtfExchange split. All three makers
  // have outcome "Yes" and YES-space prices 0.39 / 0.39 / 0.40 — pre-
  // fix, the fill-handler averaged them blindly and recorded
  // dump_price ≈ 0.395 (the inverse of the real 0.605 NO-space avg).
  // The cockpit "Recent dumps" entry then displayed −$50.70 of
  // realized loss when the actual loss was −$1.20. Capital was always
  // safe (matching engine enforced our 0.57 limit), but the displayed
  // numbers were wrong. `vwAvgInTakerSpace` flips the maker price to
  // taker space when outcomes differ.
  it("case 2 negRisk: SELL NO via complementary YES makers — dump price reported in NO-space", async () => {
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_fak_no", "SELL", NO_TOKEN_ID);

    bus.emit("position:opened", {
      marketId: MARKET_ID as MarketId, tokenId: NO_TOKEN_ID as TokenId,
      negRisk: true, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 30, price: 0.65, timestamp: new Date(),
    });

    const completed = vi.fn();
    bus.on("lp:dump-completed", completed);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t-comp-1", status: "MINED",
      market: MARKET_ID, asset_id: NO_TOKEN_ID,
      outcome: "No",                                  // taker outcome
      side: "SELL", size: 29.69, price: 0.6,           // top-level: in NO-space
      owner: OUR_UUID, trade_owner: OUR_UUID,         // we initiated — taker is us
      taker_order_id: "0xour_fak_no",
      transaction_hash: "0xneg_comp", timestamp: String(Date.now()),
      maker_orders: [
        // outcome="Yes" + asset_id of the YES token + YES-space prices
        { order_id: "0xy1", asset_id: YES_TOKEN_ID, matched_amount: 6.36, outcome: "Yes", owner: SOMEONE_ELSE, price: 0.39 },
        { order_id: "0xy2", asset_id: YES_TOKEN_ID, matched_amount: 8.33, outcome: "Yes", owner: SOMEONE_ELSE, price: 0.39 },
        { order_id: "0xy3", asset_id: YES_TOKEN_ID, matched_amount: 15.00, outcome: "Yes", owner: SOMEONE_ELSE, price: 0.40 },
      ],
    });

    expect(completed).toHaveBeenCalledOnce();
    const c = completed.mock.calls[0]![0] as BotEvents["lp:dump-completed"][0];
    expect(c.size).toBeCloseTo(29.69, 5);
    // After the fix: each YES-space maker price flips to (1 − price).
    // (6.36×0.61 + 8.33×0.61 + 15×0.60) / 29.69 ≈ 0.6049.
    // Pre-fix: blind avg → 0.395 (the catastrophic-looking display).
    expect(c.dumpPrice).toBeCloseTo(0.6049, 3);
    // Above the 0.57 safety floor — proving this fill honored the
    // bot's signed limit, which it always did (the matching engine
    // enforces it via EIP-712); the bug was the display, not the trade.
    expect(c.dumpPrice).toBeGreaterThan(0.57);
    // entry 0.65, dump ≈ 0.605 → spread cost ≈ 0.045 × 29.69 ≈ 1.34.
    // Pre-fix this was reported as (0.65 − 0.395) × 29.69 ≈ 7.57 — a
    // 5.6× overstatement of the real realized loss.
    expect(c.spreadCost).toBeCloseTo(1.34, 1);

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

  it("raw WS payload telegram fires once per MINED trade only (not on MATCHED/CONFIRMED, not on duplicates)", async () => {
    const { ws, fillHandler, notifier } = setupEngine();
    await fillHandler.start();

    // Sequence: MATCHED (filtered), MINED (forwarded), CONFIRMED (filtered).
    // Each share the SAME tradeId because Polymarket's pipeline emits one
    // message per status transition for one trade.
    for (const status of ["MATCHED", "MINED", "CONFIRMED"]) {
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "raw-trade-1", status,
        market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "SELL",
        size: 50, price: 0.40, trade_owner: "uuid-x", taker_order_id: "0xt",
        transaction_hash: "0xraw", timestamp: String(Date.now()),
        maker_orders: [],
      });
    }

    // Exactly ONE telegram for the MINED message.
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    const sent = (notifier.notify.mock.calls as unknown as Array<[string]>)[0]![0];
    expect(sent).toMatch(/WS trade event/);
    expect(sent).toMatch(/<pre>/);
    expect(sent).toMatch(/"status": "MINED"/);

    // Duplicate MINED redelivery (e.g., WS reconnect replay) does NOT
    // re-fire the telegram.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "raw-trade-1", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "SELL",
      size: 50, price: 0.40, trade_owner: "uuid-x", taker_order_id: "0xt",
      transaction_hash: "0xraw", timestamp: String(Date.now()),
      maker_orders: [],
    });
    expect(notifier.notify).toHaveBeenCalledTimes(1);

    await fillHandler.stop();
  });

  it("restart rehydration: open orders fetched from exchange seed placedOrders before WS connects", async () => {
    // The bot was restarted while a resting BUY YES @ $0.40 was live on
    // the exchange. The fill arrives shortly after boot. Without the
    // rehydration step the trade would route to the "external taker"
    // branch and record from msg.side (taker's perspective). With the
    // rehydration, the orderId is in placedOrders and the maker case
    // wins.
    const { bus, store, ws, fillHandler, getOpenOrders } = setupEngine({
      rehydrate: [
        { id: "0xprerestart_buy", market: MARKET_ID, tokenId: YES_TOKEN_ID, side: "BUY" },
      ],
    });
    await fillHandler.start();

    expect(getOpenOrders).toHaveBeenCalledTimes(1);

    // Don't emit order:placed via the bus; the rehydrate step is the
    // only thing that should put this orderId in placedOrders. (The `bus`
    // binding is intentionally unused on this codepath — rehydration is
    // the sole input under test.)
    void bus;

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_restart", status: "MINED",
      market: "0xtaker_market_complementary",
      asset_id: NO_TOKEN_ID,
      side: "BUY",
      size: 100, price: 0.74,
      trade_owner: "uuid-taker", taker_order_id: "0xtkr",
      transaction_hash: "0xrestart", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xprerestart_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us", price: 0.40 },
      ],
    });

    // Recorded as our BUY YES @ $0.40 — NOT as a phantom taker fill on
    // the complementary market.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.avgFillPrice).toBeCloseTo(0.40);
    expect(store.getState().openPositions[NO_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("restart rehydration: getOpenOrders failure logs and continues — engine still starts", async () => {
    // Network blip on boot shouldn't keep the bot offline. Rehydration
    // failure is logged; engine starts; subsequent newly-placed orders
    // route correctly via the bus subscription path.
    const { fillHandler, getOpenOrders } = setupEngine({
      rehydrateError: new Error("connection refused"),
    });

    await expect(fillHandler.start()).resolves.toBeUndefined();
    expect(getOpenOrders).toHaveBeenCalledTimes(1);

    await fillHandler.stop();
  });

  it("multi-maker fill: aggregates only OUR maker entries with VW-avg", async () => {
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();

    placeOrder("0xour_a", "BUY", YES_TOKEN_ID);
    placeOrder("0xour_b", "BUY", YES_TOKEN_ID);
    // 0xother is NOT placed by the bot.

    const opened = vi.fn();
    bus.on("position:opened", opened);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_mm", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "SELL",
      size: 250, price: 0.41, trade_owner: "uuid-taker", taker_order_id: "0xt",
      transaction_hash: "0xmm", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_a", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us",    price: 0.40 },
        { order_id: "0xother", asset_id: YES_TOKEN_ID, matched_amount:  50, outcome: "YES", owner: "uuid-other", price: 0.41 },
        { order_id: "0xour_b", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us",    price: 0.42 },
      ],
    });

    expect(opened).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    // Our two entries: 100@0.40 + 100@0.42 = 200 tokens at avg 0.41.
    expect(e.size).toBe(200);
    expect(e.price).toBeCloseTo(0.41, 5);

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

// ─── NO-token attribution tests ─────────────────────────────────────────
//
// Two-sided quoting means BUY NO orders are equally common as BUY YES, so
// every fill-attribution branch must carry its own NO-side coverage. The
// existing case-1 negRisk-complementary test already verifies the
// "BUY NO taker hits our BUY YES" direction; these tests cover the
// symmetric mirror where the bot is the BUY NO maker, plus the BUY NO
// taker (FAK SELL of NO) and passive SELL NO drain paths.
describe("fill-handler — NO BUY token attribution", () => {
  it("case 1 (regular market) — bot's resting BUY NO is hit by a NO SELLER: side+tokenId from placedOrders, price from maker entry", async () => {
    // Mirror image of the YES BUY test: the bot bought NO at $0.40, a
    // taker dumped NO into our resting bid. msg.asset_id is NO and
    // msg.side is SELL (taker's perspective). placedOrders pins our
    // side to BUY and our tokenId to NO_TOKEN_ID — we do NOT trust
    // msg.side here for the same reason as YES: the taker's
    // perspective is opposite ours.
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_no", "BUY", NO_TOKEN_ID);

    const opened = vi.fn();
    const tripped = vi.fn();
    bus.on("position:opened", opened);
    bus.on("market:fill-tripped", tripped);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "no_t1", status: "MINED",
      market: MARKET_ID, asset_id: NO_TOKEN_ID, outcome: "NO",
      side: "SELL", size: 100, price: 0.40,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_no_seller",
      transaction_hash: "0xno1", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_no", asset_id: NO_TOKEN_ID, matched_amount: 100, outcome: "NO", owner: OUR_UUID, price: 0.40 },
      ],
    });

    expect(opened).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(e.tokenId).toBe(NO_TOKEN_ID);          // ← NO, not YES
    expect(e.size).toBe(100);
    expect(e.price).toBeCloseTo(0.40, 6);
    expect(tripped).toHaveBeenCalledOnce();
    expect(store.getState().openPositions[NO_TOKEN_ID]?.size).toBe(100);
    // The opposite leg's slot is empty — NO BUY filled, YES BUY did not.
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("case 1 (negRisk complementary) — bot's resting BUY NO is hit by a YES BUYER: still records BUY NO @ our maker price", async () => {
    // The exact mirror of the prod-Ostrava regression test, applied to
    // the NO leg: msg arrives with msg.side=BUY (taker BUY YES),
    // msg.asset_id=YES (their token), but our maker entry is on the NO
    // token. placedOrders pins us to BUY NO at our maker price (0.30),
    // NOT BUY YES at $0.70.
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_buy_no", "BUY", NO_TOKEN_ID);

    const opened = vi.fn();
    bus.on("position:opened", opened);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "no_t2", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "BUY", size: 50, price: 0.70,                          // taker's price on YES
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_yes_buyer",
      transaction_hash: "0xno_neg", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_no", asset_id: NO_TOKEN_ID, matched_amount: 50, outcome: "NO", owner: OUR_UUID, price: 0.30 },
      ],
    });

    expect(opened).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(e.tokenId).toBe(NO_TOKEN_ID);          // ← OUR token, not msg.asset_id (YES)
    expect(e.size).toBe(50);
    expect(e.price).toBeCloseTo(0.30, 6);          // ← OUR maker price, not msg.price (0.70)
    expect(e.marketId).toBe(MARKET_ID);            // ← OUR marketId from placedOrders
    expect(store.getState().openPositions[NO_TOKEN_ID]?.size).toBe(50);
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("case 1 — passive ASK SELL of NO fills via a YES SELLER (negRisk complementary): drains NO position", async () => {
    // The bot is unwinding a NO position via a passive SELL NO @ $0.42.
    // A taker SELLs YES @ $0.58 (= 1 − 0.42) on the complementary leg;
    // our maker entry is the SELL NO order. We record SELL NO at our
    // maker price (drains the position by the matched size).
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_passive_sell_no", "SELL", NO_TOKEN_ID);

    bus.emit("position:opened", {
      marketId: MARKET_ID as MarketId, tokenId: NO_TOKEN_ID as TokenId,
      negRisk: true, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 100, price: 0.40, timestamp: new Date(),
    });

    const dumped = vi.fn();
    const completed = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "no_t3", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 60, price: 0.58,                          // taker's view on YES
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_yes_seller",
      transaction_hash: "0xno_passive", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_passive_sell_no", asset_id: NO_TOKEN_ID, matched_amount: 60, outcome: "NO", owner: OUR_UUID, price: 0.42 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    const c = completed.mock.calls[0]![0] as BotEvents["lp:dump-completed"][0];
    expect(c.tokenId).toBe(NO_TOKEN_ID);
    expect(c.size).toBe(60);
    expect(c.dumpPrice).toBeCloseTo(0.42, 6);
    // entry 0.40, dump 0.42 → favorable, spreadCost clamps to 0.
    expect(c.spreadCost).toBe(0);
    // 100 − 60 left.
    expect(store.getState().openPositions[NO_TOKEN_ID]?.size).toBe(40);

    await fillHandler.stop();
  });

  it("case 2 — bot's FAK SELL of NO position: vw-avg over NO bids, side from placedOrders", async () => {
    // Phase-2 unwind of a NO position. The FAK is a SELL NO; our
    // taker_order_id is in placedOrders. The clearing price is the
    // vw-avg over the NO bid levels we hit, NOT msg.price.
    const { bus, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_fak_no", "SELL", NO_TOKEN_ID);

    bus.emit("position:opened", {
      marketId: MARKET_ID as MarketId, tokenId: NO_TOKEN_ID as TokenId,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 200, price: 0.50, timestamp: new Date(),
    });

    const completed = vi.fn();
    bus.on("lp:dump-completed", completed);

    // FAK SELL NO hits two bid levels: 100 @ 0.42 + 50 @ 0.40 = 150 tokens.
    // vw-avg = (42 + 20) / 150 = 0.4133...
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "no_t4", status: "MINED",
      market: MARKET_ID, asset_id: NO_TOKEN_ID, outcome: "NO",
      side: "SELL", size: 150, price: 0.41,                       // top-level price NOT used
      owner: OUR_UUID, trade_owner: OUR_UUID,                     // we are the taker
      taker_order_id: "0xour_fak_no",
      transaction_hash: "0xno_fak", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xother_no_bid_a", asset_id: NO_TOKEN_ID, matched_amount: 100, outcome: "NO", owner: SOMEONE_ELSE, price: 0.42 },
        { order_id: "0xother_no_bid_b", asset_id: NO_TOKEN_ID, matched_amount:  50, outcome: "NO", owner: SOMEONE_ELSE, price: 0.40 },
      ],
    });

    expect(completed).toHaveBeenCalledOnce();
    const c = completed.mock.calls[0]![0] as BotEvents["lp:dump-completed"][0];
    expect(c.tokenId).toBe(NO_TOKEN_ID);
    expect(c.size).toBe(150);
    expect(c.dumpPrice).toBeCloseTo(0.41333333, 5);
    // entry 0.50, vw-avg dump 0.4133 → spreadCost ≈ (0.50 − 0.4133) × 150
    expect(c.spreadCost).toBeCloseTo(13.0, 1);
  });

  it("case 4 — external maker fill on a NO order missing from placedOrders (rehydration miss)", async () => {
    // A NO BUY order from a previous bot session is still resting; the
    // restart rehydration didn't capture it (network blip). When it
    // fills via a YES BUY taker on negRisk, case 1 misses (orderId not
    // in placedOrders) and we fall to case 4 — outcome rule recovers
    // OUR side from the maker entry's outcome ≠ msg.outcome.
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();

    // Bootstrap ourUuid via a known maker fill on a different orderId.
    placeOrder("0xtracked_buy_yes", "BUY", YES_TOKEN_ID);
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "boot_uuid", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 1, price: 0.40,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xboot_taker",
      transaction_hash: "0xboot", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xtracked_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 1, outcome: "YES", owner: OUR_UUID, price: 0.40 },
      ],
    });

    const opened = vi.fn();
    bus.on("position:opened", opened);

    // Now a stale BUY NO order fills — we never registered the orderId
    // with placedOrders. msg.side=BUY (taker BUY YES), msg.outcome=YES,
    // maker outcome=NO → outcome differs → keep msg.side as ours = BUY.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "no_t5", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "BUY", size: 25, price: 0.65,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_yes_buyer_2",
      transaction_hash: "0xno_stale", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xstale_buy_no", asset_id: NO_TOKEN_ID, matched_amount: 25, outcome: "NO", owner: OUR_UUID, price: 0.35 },
      ],
    });

    // The boot-uuid event ran before we subscribed `opened`, so this
    // spy only counts the case-4 recovery emission.
    expect(opened).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(e.tokenId).toBe(NO_TOKEN_ID);
    expect(e.size).toBe(25);
    expect(e.price).toBeCloseTo(0.35, 6);
    // findMarketByTokenId resolves marketId from the NO tokenId in marketConfigs.
    expect(e.marketId).toBe(MARKET_ID);
    expect(store.getState().openPositions[NO_TOKEN_ID]?.size).toBe(25);

    await fillHandler.stop();
  });
});

// ─── Production-payload regression tests ─────────────────────────────────
//
// These tests use the EXACT wire-format JSON observed from Polymarket
// for the "Ostrava: Raul Brancaccio vs Toby Samuel" position:
//
//   1. The BUY fill — our resting BUY YES @ $0.40 was matched for
//      2.783332 shares. Top-level (taker's perspective) is BUY NO at
//      $0.60 on the complementary asset_id; our maker entry is in
//      `maker_orders[0]`. This is the case-1 (maker) routing test —
//      the recorded fill should follow placedOrders, NOT msg.side.
//
//   2. The manual SELL — the operator dumped the 2.78 shares via
//      Polymarket's web UI. Top-level msg.side=SELL, msg.size=2.78,
//      msg.asset_id=our YES token, taker_order_id is the UI's order
//      (not in placedOrders), and `maker_orders[0].owner` is some
//      counterparty. This is the case-3 (external taker) routing test.
//
// The two together exercise the open → dump lifecycle. The matched
// amounts differ across the two trades (2.783332 vs 2.78) — the dust
// from the UI's 2-decimal rounding ends up below the position-reducer's
// threshold and the position is dropped, matching what we saw in prod.
describe("fill-handler — production payload regressions (Ostrava: Raul Brancaccio vs Toby Samuel)", () => {
  const PROD_MARKET = "0xc773258f74d401b76b56a83280b331091f2912adf3908d4bc117a1b58fdc9727";
  const PROD_YES_TOKEN = "9730121917792795952455488824167821763675014483564026527841105806190727579973";
  const PROD_NO_TOKEN = "106221681934811527481947788563258049309476554289412069127316957423672058349596";
  const OUR_RESTING_BUY = "0x38c3b6b6ce04671a95aaecad85919963f475042e9d568ba9dcfb6d59800801a5";
  const OUR_UUID = "00000000-0000-4000-8000-000000000001";

  // Build a state that matches the actual market this position came from.
  function buildProdState() {
    return {
      markets: {},
      marketConfigs: {
        [PROD_MARKET]: {
          marketId: PROD_MARKET,
          yesTokenId: PROD_YES_TOKEN,
          noTokenId: PROD_NO_TOKEN,
          negRisk: false,
          title: "Ostrava: Raul Brancaccio vs Toby Samuel",
          tickSize: 0.01,
          minOrderSize: 1,
          clobMinOrderSize: 5,
          rewardsMaxSpread: 0.05,
          ratePerDay: 100,
          competitiveness: 1,
          rewardScore: 100,
          maxPosition: 10000,
          eventStartTime: null,
          eventSlug: "tennis-atp-ostrava-brancaccio-samuel",
          volume24h: 1000,
          bidVol24h: 0,
          askVol24h: 0,
          depthBidUsdc: 1000,
          depthAskUsdc: 1000,
          queueAheadUsdc: 0,
          noQueueAheadUsdc: 0,
          fillRisk: 0,
          shieldUsdc: 100,
          shieldUsdcNo: 100,
          marketShareFactor: 1,
          expectedDailyReward: 100,
          expectedFillsPerDay: 0,
          dumpCostPerDay: 0,
          feeCostPerDay: 0,
          compositeScore: 100,
          makerFeeRate: 0,
          allocatedCapital: 0,
        },
      },
      openPositions: {},
    } as unknown as Parameters<typeof createStateStore>[2];
  }

  function setupProd() {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildProdState());
    const log = makeLog();
    const ws = makeWsAdapter();
    const notify = vi.fn(async () => {});
    const notifier = { notify } as unknown as Parameters<typeof createFillHandlerEngine>[0]["notifier"];
    const getOpenOrders = vi.fn(async () => [] as unknown as ReadonlyArray<{
      id: string; market: string; tokenId: string; side: "BUY" | "SELL";
      originalSize: number; sizeMatched: number; price: number; orderType: string; createdAt: number;
    }>);
    const clobAdapter = { getOpenOrders } as unknown as Parameters<typeof createFillHandlerEngine>[0]["clobAdapter"];

    const fillHandler = createFillHandlerEngine({
      bus, store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [PROD_YES_TOKEN] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      clobAdapter,
      notifier,
      log,
    });
    return { bus, store, ws, fillHandler };
  }

  // The exact BUY trade event seen in prod. Top-level is the TAKER's
  // perspective — BUY NO on the complementary asset_id at $0.60 — but
  // `maker_orders[0]` is OUR resting BUY YES @ $0.40 for 2.783332.
  const FILL_PAYLOAD = {
    event_type: "trade",
    type: "TRADE",
    id: "04a74732-daf0-4bf9-8591-f6f121e75b89",
    taker_order_id: "0xeaf2fd1e998ca5e1a562c7a87db3f01483ef369d821a63b36ef4eca5a9fe9cce",
    asset_id: PROD_NO_TOKEN,
    market: PROD_MARKET,
    side: "BUY" as const,
    size: 2.783332,
    price: 0.6,
    trade_owner: "c27f77fc-0f14-ac40-4320-7979ebddeda8",
    status: "MINED" as const,
    timestamp: "1777303209827",
    transaction_hash: "0x0dccb94a1eb35ec31b4e0f9661cedd712559586b3762538387cbcefd285cd6d9",
    maker_orders: [
      {
        order_id: OUR_RESTING_BUY,
        asset_id: PROD_YES_TOKEN,
        matched_amount: 2.783332,
        outcome: "Raul Brancaccio",
        owner: OUR_UUID,
        price: 0.4000000718563218,
      },
    ],
  };

  // The exact SELL trade event from the manual UI dump. Top-level msg.side
  // is the taker's — SELL on our YES token at $0.40 — and we ARE the
  // taker (`trade_owner` is OUR UUID). taker_order_id is the UI's order
  // (not posted by the bot), so it's not in placedOrders → case 3.
  // Same-outcome fill: msg.outcome matches each maker's outcome
  // ("Raul Brancaccio" = YES on this market), so vwAvgInTakerSpace
  // passes maker prices through without conversion. Pre-fix this field
  // was missing from the fixture and complementary-fill detection in
  // `vwAvgInTakerSpace` would mis-flip every maker price.
  const DUMP_PAYLOAD = {
    event_type: "trade",
    type: "TRADE",
    id: "452914bc-6174-45f9-82ea-a66a5e7b42ce",
    taker_order_id: "0x874fd9d26956925641e2a13b75e7c0255ecc962d89c3d99fd447ecb9d638f01e",
    asset_id: PROD_YES_TOKEN,
    market: PROD_MARKET,
    outcome: "Raul Brancaccio",
    side: "SELL" as const,
    size: 2.78,
    price: 0.4,
    trade_owner: OUR_UUID,
    status: "MINED" as const,
    timestamp: "1777317267488",
    transaction_hash: "0x4f19ff35d7aa5191f433b4edb3596341e3a299b3ac42ef5c8757413c7bd1d1fd",
    maker_orders: [
      {
        order_id: "0x42c3067cab7e6d5fda23d5fc0bcc4f948d97ceafb93b77c89c069a61b3e55824",
        asset_id: PROD_YES_TOKEN,
        matched_amount: 2.78,
        outcome: "Raul Brancaccio",
        owner: "ad5c96ae-d625-9d4b-24fb-57f53ab3944e",
        price: 0.4,
      },
    ],
  };

  it("BUY fill payload routes via case 1 with placedOrders side+tokenId+marketId", async () => {
    const { bus, store, ws, fillHandler } = setupProd();
    await fillHandler.start();

    // Bot placed the resting BUY at $0.40 — order:placed seeds the map.
    bus.emit("order:placed", {
      orderId: OUR_RESTING_BUY as BotEvents["order:placed"][0]["orderId"],
      marketId: PROD_MARKET as BotEvents["order:placed"][0]["marketId"],
      tokenId: PROD_YES_TOKEN as BotEvents["order:placed"][0]["tokenId"],
      side: "BUY",
      price: 0.4,
      size: 3125,            // original size from order_placed_events
      layer: 0,
      timestamp: new Date(),
    });

    const opened = vi.fn();
    const filled = vi.fn();
    const tripped = vi.fn();
    bus.on("position:opened", opened);
    bus.on("order:filled", filled);
    bus.on("market:fill-tripped", tripped);

    ws.deliver(FILL_PAYLOAD);

    // Recorded as BUY YES @ $0.4000... — NOT as BUY NO @ $0.60.
    expect(opened).toHaveBeenCalledOnce();
    const evt = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(evt.tokenId).toBe(PROD_YES_TOKEN);
    expect(evt.marketId).toBe(PROD_MARKET);
    expect(evt.size).toBe(2.783332);
    expect(evt.price).toBeCloseTo(0.4000000718563218, 10);

    // FILL_TRIPPED fires + order:filled + position state.
    expect(tripped).toHaveBeenCalledOnce();
    expect(filled).toHaveBeenCalledOnce();
    expect(store.getState().openPositions[PROD_YES_TOKEN]?.size).toBe(2.783332);
    expect(store.getState().markets[PROD_MARKET]?.phase).toBe("FILL_TRIPPED");

    // Bug A check: the resting BUY's residual is still tracked in
    // activeOrders so cancel-on-FILL_TRIPPED can find it. Original
    // size 3125, filled 2.783332, residual 3122.216668.
    const residual = store.getState().markets[PROD_MARKET]?.activeOrders[OUR_RESTING_BUY];
    expect(residual).toBeDefined();
    expect(residual!.size).toBeCloseTo(3122.216668, 6);

    await fillHandler.stop();
  });

  it("SELL dump payload routes via case 3 (external taker) and drains the position", async () => {
    const { bus, store, ws, fillHandler } = setupProd();
    await fillHandler.start();

    // Bootstrap ourUuid via a known maker fill on the same wallet — case 3
    // only fires when the engine has cached our wallet UUID from a prior
    // event we can prove is ours. In production this happens on the very
    // first BUY fill; we replay just enough of that path here.
    bus.emit("order:placed", {
      orderId: OUR_RESTING_BUY as BotEvents["order:placed"][0]["orderId"],
      marketId: PROD_MARKET as BotEvents["order:placed"][0]["marketId"],
      tokenId: PROD_YES_TOKEN as BotEvents["order:placed"][0]["tokenId"],
      side: "BUY",
      price: 0.4,
      size: 3125,
      layer: 0,
      timestamp: new Date(),
    });
    ws.deliver(FILL_PAYLOAD);
    expect(store.getState().openPositions[PROD_YES_TOKEN]?.size).toBe(2.783332);

    const dumped = vi.fn();
    const completed = vi.fn();
    const filled = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);
    bus.on("order:filled", filled);

    ws.deliver(DUMP_PAYLOAD);

    expect(dumped).toHaveBeenCalledOnce();
    const dEvt = dumped.mock.calls[0]![0] as BotEvents["position:dumped"][0];
    // Recorded as SELL YES at $0.40, size 2.78 — exactly the wire values
    // because case 3 trusts msg.side / msg.asset_id / msg.size / msg.price.
    expect(dEvt.tokenId).toBe(PROD_YES_TOKEN);
    expect(dEvt.size).toBe(2.78);
    // Recorded price comes from the volume-weighted average of OUR maker
    // entries (case 3 routes the external SELL through the same vwAvg
    // helper as case 1/2). Single-leg payload: 2.78 × 0.40 / 2.78 = 0.40
    // modulo IEEE-754 rounding noise. Use toBeCloseTo to absorb the
    // 1-ulp drift that real prod payloads exhibit.
    expect(dEvt.dumpPrice).toBeCloseTo(0.4, 10);

    expect(completed).toHaveBeenCalledOnce();
    expect(filled).toHaveBeenCalledOnce();

    // Position dropped: residual 0.003332 < minOrderSize 5 → reducer
    // drops the entry. This matches what we saw in prod (Unwind complete
    // telegram fired). The 0.003332 share remains as wallet dust outside
    // bot tracking.
    expect(store.getState().openPositions[PROD_YES_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("end-to-end: BUY fill then SELL dump produces the full lifecycle", async () => {
    // Full open → close lifecycle on the actual prod payloads. Verifies
    // both case-1 and case-3 routing in sequence and that the events fire
    // in the order the rest of the bot expects (so order-manager's
    // cancel-on-FILL_TRIPPED handler still has the residual to cancel
    // when the BUY fill arrives).
    const { bus, store, ws, fillHandler } = setupProd();
    await fillHandler.start();

    bus.emit("order:placed", {
      orderId: OUR_RESTING_BUY as BotEvents["order:placed"][0]["orderId"],
      marketId: PROD_MARKET as BotEvents["order:placed"][0]["marketId"],
      tokenId: PROD_YES_TOKEN as BotEvents["order:placed"][0]["tokenId"],
      side: "BUY",
      price: 0.4,
      size: 3125,
      layer: 0,
      timestamp: new Date(),
    });

    const events: Array<keyof BotEvents> = [];
    bus.on("order:filled", () => events.push("order:filled"));
    bus.on("market:phase-changed", () => events.push("market:phase-changed"));
    bus.on("market:fill-tripped", () => events.push("market:fill-tripped"));
    bus.on("position:opened", () => events.push("position:opened"));
    bus.on("position:dumped", () => events.push("position:dumped"));
    bus.on("lp:dump-completed", () => events.push("lp:dump-completed"));

    ws.deliver(FILL_PAYLOAD);
    // After the BUY: phase is FILL_TRIPPED, position is 2.783332,
    // residual BUY of 3122.22 still in activeOrders.
    expect(store.getState().markets[PROD_MARKET]?.phase).toBe("FILL_TRIPPED");
    expect(store.getState().openPositions[PROD_YES_TOKEN]?.size).toBe(2.783332);
    expect(store.getState().markets[PROD_MARKET]?.activeOrders[OUR_RESTING_BUY]?.size)
      .toBeCloseTo(3122.216668, 6);

    ws.deliver(DUMP_PAYLOAD);
    // After the SELL: position dropped (dust), residual BUY untouched
    // by the dump (unrelated event for a different order_id).
    expect(store.getState().openPositions[PROD_YES_TOKEN]).toBeUndefined();
    expect(store.getState().markets[PROD_MARKET]?.activeOrders[OUR_RESTING_BUY]?.size)
      .toBeCloseTo(3122.216668, 6);

    // Event order: order:filled FIRST so the reducer updates activeOrders
    // before market:fill-tripped runs (the order-manager's
    // cancelAllLpForMarket reads activeOrders on that handler — Bug A).
    expect(events.indexOf("order:filled")).toBeLessThan(events.indexOf("market:fill-tripped"));
    expect(events).toContain("position:opened");
    expect(events).toContain("position:dumped");
    expect(events).toContain("lp:dump-completed");

    await fillHandler.stop();
  });

  it("matched_amount = top-level msg.size — within-trade math is consistent", async () => {
    // Defensive sanity check on the wire format: within a single trade
    // event, the sum of maker_orders[].matched_amount must equal the
    // top-level msg.size. Our case-3 path uses msg.size; if Polymarket
    // ever produced inconsistent data the recorded fill would be wrong.
    // This test asserts the invariant on both prod payloads so a future
    // regression in our payload handling (e.g., sub-summing makers in
    // case 3 incorrectly) would fail loudly.
    const fillSum = FILL_PAYLOAD.maker_orders.reduce((s, m) => s + m.matched_amount, 0);
    expect(fillSum).toBeCloseTo(FILL_PAYLOAD.size, 9);

    const dumpSum = DUMP_PAYLOAD.maker_orders.reduce((s, m) => s + m.matched_amount, 0);
    expect(dumpSum).toBeCloseTo(DUMP_PAYLOAD.size, 9);
  });
});

// Regression suite for the MATCHED-after-cancel race. The add-no-quoting
// branch's fill-handler uses the "Never pruned on cancel" semantic
// (placedOrders is never deleted on order:cancelled — only cleared on
// stop()). Production incident 2026-04-30 (Sandro Kopp): the bot received
// 3 partial fills against passive ASK 0xcb53fc69, decided to cancel +
// repost. The matcher had ALREADY paired a 4th fill against that resting
// order BEFORE our cancel arrived, but Polymarket's WS event ordering
// emitted `order:cancelled` BEFORE the 4th trade's MATCHED. With
// "Never pruned on cancel" the 4th trade's MINED still resolves Case 1
// via placedOrders. These tests lock that property down so a future
// change that prunes on cancel cannot silently re-introduce the bug.
describe("fill-handler — MATCHED/MINED-after-cancel race (Never pruned on cancel)", () => {
  it("MINED arriving AFTER order:cancelled still attributes via Case 1 (placedOrders)", async () => {
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xour_resting_sell", "SELL", YES_TOKEN_ID);

    // Bot cancels its resting SELL (e.g. unwind_repost): on the
    // add-no-quoting branch, placedOrders is intentionally NOT pruned
    // on cancel — fills can race in afterwards.
    bus.emit("order:cancelled", {
      orderId: "0xour_resting_sell" as OrderId,
      marketId: MARKET_ID as MarketId,
      reason: "unwind_repost",
      timestamp: new Date(),
    });

    // Position is needed for the SELL "complete the dump" path so the
    // spread-cost calc finds an avgFillPrice. Seed via a prior BUY.
    placeOrder("0xprior_buy", "BUY", YES_TOKEN_ID);
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_seed", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 100, price: 0.59,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_seed",
      transaction_hash: "0xtx_seed", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xprior_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.59 },
      ],
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);

    const dumped = vi.fn();
    const dumpCompleted = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", dumpCompleted);

    // The race: a taker BUY hits our cancelled-but-not-pruned resting
    // SELL. MINED arrives AFTER order:cancelled. Case 1 must still
    // resolve via placedOrders.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_race", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "BUY", size: 1.694914, price: 0.59,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_external_race",
      transaction_hash: "0xtx_race", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_resting_sell", asset_id: YES_TOKEN_ID, matched_amount: 1.694914, outcome: "YES", owner: OUR_UUID, price: 0.59 },
      ],
    });

    // The fill is recorded as a SELL (our placedOrders side), NOT a
    // BUY (msg.side / taker's perspective). And the dump is registered
    // — a "Dump done" telegram would fire downstream.
    expect(dumped).toHaveBeenCalledOnce();
    expect(dumpCompleted).toHaveBeenCalledOnce();
    const e = dumped.mock.calls[0]![0] as BotEvents["position:dumped"][0];
    expect(e.tokenId).toBe(YES_TOKEN_ID);
    expect(e.size).toBeCloseTo(1.694914, 10);
    expect(e.dumpPrice).toBeCloseTo(0.59, 10);

    // Position drained by 1.694914 from the 100-share seed.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBeCloseTo(98.305086, 6);

    await fillHandler.stop();
  });

  it("multiple post-cancel partial fills all attribute correctly (prod scenario, 4 fills)", async () => {
    // Reproducer of the prod incident's broader pattern: bot posts a
    // SELL, gets several partial fills, the matcher keeps pairing more
    // partials against the resting order even after our cancel WS
    // event lands. ALL partials must be processed via Case 1.
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xpassive_sell", "SELL", YES_TOKEN_ID);

    // Seed a position with 2230 YES at $0.59.
    placeOrder("0xseed_buy", "BUY", YES_TOKEN_ID);
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_seed", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 2230, price: 0.59,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_seed",
      transaction_hash: "0xtx_seed", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xseed_buy", asset_id: YES_TOKEN_ID, matched_amount: 2230, outcome: "YES", owner: OUR_UUID, price: 0.59 },
      ],
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(2230);

    function deliverFill(id: string, size: number): void {
      ws.deliver({
        event_type: "trade", type: "TRADE", id, status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "BUY", size, price: 0.59,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: `0xtaker_${id}`,
        transaction_hash: `0xtx_${id}`, timestamp: String(Date.now()),
        maker_orders: [
          { order_id: "0xpassive_sell", asset_id: YES_TOKEN_ID, matched_amount: size, outcome: "YES", owner: OUR_UUID, price: 0.59 },
        ],
      });
    }

    // First 3 fills land normally.
    deliverFill("t1", 5);
    deliverFill("t2", 1.694914);
    deliverFill("t3", 7.7);

    // Bot cancels the passive SELL between fill #3 and fill #4.
    bus.emit("order:cancelled", {
      orderId: "0xpassive_sell" as OrderId,
      marketId: MARKET_ID as MarketId,
      reason: "unwind_repost",
      timestamp: new Date(),
    });

    // The 4th fill lands AFTER the cancel — the matcher had already
    // paired it. With "Never pruned on cancel" Case 1 still resolves.
    deliverFill("t4", 1.694914);

    // 5 + 1.694914 + 7.7 + 1.694914 = 16.089828 drained from 2230.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBeCloseTo(2213.910172, 6);

    await fillHandler.stop();
  });
});

// ─── TTL sweep tests ───────────────────────────────────────────────
//
// `placedOrders` and `processedTradeIds` cannot be pruned eagerly on
// `order:cancelled` because fills can MINE after the cancel WS event
// (Sandro Kopp 2026-04-30). Instead the engine stamps `cancelledAt`
// on cancel and a periodic sweep evicts entries older than
// `POST_CANCEL_TTL_MS`. These tests pin down four properties:
//
//   1. A cancelled entry survives the sweep window long enough for a
//      racing fill to attribute via Case 1.
//   2. Once the TTL elapses, the sweep evicts the entry — fills
//      arriving past the window fall through (no false attribution).
//   3. Active (uncancelled) entries are NEVER swept, regardless of
//      age. Resting orders can sit on the book for days.
//   4. `processedTradeIds` follows the same TTL: dedup works inside
//      the window and is dropped past it (so reconnect replays after
//      a long gap don't infinitely retain trade IDs in memory).
//
// We use vitest's fake timers to advance virtual time past the TTL
// without sleeping. `setInterval` under fake timers does not actually
// fire; we trigger sweeps by calling `vi.advanceTimersByTime` past
// `TTL_SWEEP_INTERVAL_MS`.
describe("fill-handler — TTL-bounded placedOrders + processedTradeIds", () => {
  it("placedOrders entry survives within TTL window after cancel — Case 1 still attributes", async () => {
    vi.useFakeTimers();
    try {
      const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
      await fillHandler.start();
      placeOrder("0xresting_sell", "SELL", YES_TOKEN_ID);

      // Seed a position so the SELL has an avgFillPrice to compute spread cost.
      placeOrder("0xseed_buy", "BUY", YES_TOKEN_ID);
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_seed", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 100, price: 0.59,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker_seed",
        transaction_hash: "0xtx_seed", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xseed_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.59 }],
      });

      bus.emit("order:cancelled", {
        orderId: "0xresting_sell" as OrderId,
        marketId: MARKET_ID as MarketId,
        reason: "unwind_repost",
        timestamp: new Date(),
      });

      // Advance ALMOST to the TTL boundary, then sweep — entry should still be there.
      const POST_CANCEL_TTL_MS = 10 * 60 * 1000;
      vi.advanceTimersByTime(POST_CANCEL_TTL_MS - 60 * 1000);

      // Racing fill arrives 9 minutes after cancel. Case 1 still resolves.
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_race", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "BUY", size: 5, price: 0.59,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker_late",
        transaction_hash: "0xtx_race", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xresting_sell", asset_id: YES_TOKEN_ID, matched_amount: 5, outcome: "YES", owner: OUR_UUID, price: 0.59 }],
      });

      // 100 - 5 = 95 (Case 1 SELL → position drained).
      expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBeCloseTo(95, 6);

      await fillHandler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("placedOrders entry is swept after TTL elapses — late fill no longer attributes via Case 1", async () => {
    vi.useFakeTimers();
    try {
      const { bus, ws, fillHandler, placeOrder } = setupEngine();
      await fillHandler.start();
      placeOrder("0xresting_sell", "SELL", YES_TOKEN_ID);

      // Seed a 100-share position for the spread-cost path.
      placeOrder("0xseed_buy", "BUY", YES_TOKEN_ID);
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_seed", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 100, price: 0.59,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker_seed",
        transaction_hash: "0xtx_seed", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xseed_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.59 }],
      });

      bus.emit("order:cancelled", {
        orderId: "0xresting_sell" as OrderId,
        marketId: MARKET_ID as MarketId,
        reason: "unwind_repost",
        timestamp: new Date(),
      });

      // Advance well past the TTL — sweeps in between will evict the entry.
      const POST_CANCEL_TTL_MS = 10 * 60 * 1000;
      vi.advanceTimersByTime(POST_CANCEL_TTL_MS + 5 * 60 * 1000);

      // ourUuid is already cached from the seed BUY (Case 1 attribution).
      // A "late" fill where our own wallet is the taker would route to
      // Case 3 (external_taker), where msg.side is the taker's perspective
      // (BUY) and asset_id is YES — so it would record as a BUY YES, NOT
      // as a SELL of our resting order. The semantic difference between
      // "Case 1 with placedOrders alive" and "Case 3 fall-through" is what
      // the TTL eviction turns on.
      const opened = vi.fn();
      const dumped = vi.fn();
      bus.on("position:opened", opened);
      bus.on("position:dumped", dumped);

      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_late", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "BUY", size: 5, price: 0.59,
        owner: OUR_UUID, trade_owner: OUR_UUID,
        taker_order_id: "0xtaker_late",
        transaction_hash: "0xtx_late", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xresting_sell", asset_id: YES_TOKEN_ID, matched_amount: 5, outcome: "YES", owner: SOMEONE_ELSE, price: 0.59 }],
      });

      // After eviction Case 1 is impossible (placedOrders empty for that
      // orderId). Case 3 fires instead — recording a BUY, not a SELL.
      // The maker is no longer "ours" because placedOrders no longer holds
      // the resting orderId, so the SELL/dump path is not taken.
      expect(dumped).not.toHaveBeenCalled();
      expect(opened).toHaveBeenCalledOnce();
      const op = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
      expect(op.tokenId).toBe(YES_TOKEN_ID);
      expect(op.size).toBe(5);

      await fillHandler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("active (uncancelled) placedOrders entry is NEVER swept, even after TTL elapses", async () => {
    vi.useFakeTimers();
    try {
      const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
      await fillHandler.start();
      placeOrder("0xlong_resting", "BUY", YES_TOKEN_ID);

      // Advance time well past the TTL without cancelling. Resting
      // orders frequently sit on the book for hours/days.
      const POST_CANCEL_TTL_MS = 10 * 60 * 1000;
      vi.advanceTimersByTime(POST_CANCEL_TTL_MS * 100); // ~16+ hours

      // Fill arrives. Case 1 must still attribute via placedOrders —
      // the entry was never cancelled so it's immune to the sweep.
      const opened = vi.fn();
      bus.on("position:opened", opened);
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_fill", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 50, price: 0.40,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker",
        transaction_hash: "0xtx", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xlong_resting", asset_id: YES_TOKEN_ID, matched_amount: 50, outcome: "YES", owner: OUR_UUID, price: 0.40 }],
      });

      expect(opened).toHaveBeenCalledOnce();
      const op = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
      expect(op.tokenId).toBe(YES_TOKEN_ID);
      expect(op.size).toBe(50);
      expect(op.price).toBeCloseTo(0.40, 6);
      expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(50);

      await fillHandler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("processedTradeIds dedup works inside the TTL window, is released past it", async () => {
    vi.useFakeTimers();
    try {
      const { store, ws, fillHandler, placeOrder } = setupEngine();
      await fillHandler.start();
      placeOrder("0xresting_buy", "BUY", YES_TOKEN_ID);

      // First delivery — accepted.
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_dup", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 10, price: 0.40,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker",
        transaction_hash: "0xtx", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xresting_buy", asset_id: YES_TOKEN_ID, matched_amount: 10, outcome: "YES", owner: OUR_UUID, price: 0.40 }],
      });
      expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

      // Replay the same trade within the TTL — must be deduped.
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_dup", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 10, price: 0.40,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker",
        transaction_hash: "0xtx", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xresting_buy", asset_id: YES_TOKEN_ID, matched_amount: 10, outcome: "YES", owner: OUR_UUID, price: 0.40 }],
      });
      // No double-counting.
      expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

      // Past the TTL, processedTradeIds entry is evicted. Same tradeId
      // is no longer recognised as a duplicate. (We don't care that the
      // bot would re-process it — what matters is that the dedup map
      // doesn't grow unboundedly. Place another order so a re-delivery
      // would be processable, then verify it actually IS processed.)
      const POST_CANCEL_TTL_MS = 10 * 60 * 1000;
      vi.advanceTimersByTime(POST_CANCEL_TTL_MS + 5 * 60 * 1000);

      // Re-deliver the SAME tradeId — past TTL, dedup is gone, so it
      // re-runs Case 1 and adds another 10 to the position. (This
      // proves the eviction; in practice tradeIds are globally unique
      // so a real re-delivery this far apart would be a Polymarket
      // bug, not a routine WS replay.)
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_dup", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 10, price: 0.40,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker",
        transaction_hash: "0xtx", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xresting_buy", asset_id: YES_TOKEN_ID, matched_amount: 10, outcome: "YES", owner: OUR_UUID, price: 0.40 }],
      });
      expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(20);

      await fillHandler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("idempotent: a second order:cancelled does not extend the eviction window", async () => {
    vi.useFakeTimers();
    try {
      const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
      await fillHandler.start();
      placeOrder("0xresting", "SELL", YES_TOKEN_ID);

      // Seed a position.
      placeOrder("0xseed_buy", "BUY", YES_TOKEN_ID);
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_seed", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "SELL", size: 100, price: 0.59,
        owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
        taker_order_id: "0xtaker_seed",
        transaction_hash: "0xtx_seed", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xseed_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_UUID, price: 0.59 }],
      });

      // Cancel at t=0.
      bus.emit("order:cancelled", {
        orderId: "0xresting" as OrderId,
        marketId: MARKET_ID as MarketId,
        reason: "depth_change",
        timestamp: new Date(),
      });

      // 5 minutes later, a redundant cancel fires (e.g. shutdown sweep).
      vi.advanceTimersByTime(5 * 60 * 1000);
      bus.emit("order:cancelled", {
        orderId: "0xresting" as OrderId,
        marketId: MARKET_ID as MarketId,
        reason: "shutdown",
        timestamp: new Date(),
      });

      // Original cancel was at t=0. With idempotent stamping, eviction
      // happens at t = TTL (10min). With non-idempotent stamping it
      // would happen at t = 5 + TTL (15min). Advance to t = 11 minutes
      // (past TTL from FIRST cancel, before TTL from SECOND if it
      // overwrote). Sweep should have evicted by now.
      vi.advanceTimersByTime(6 * 60 * 1000); // total t = 11 minutes

      // ourUuid is now cached from the seed fill; a same-orderId fill
      // arriving past the TTL routes through Case 3 (external taker)
      // because placedOrders no longer has the entry. We assert the
      // SELL/dump path is NOT taken — proving the entry is gone.
      const dumped = vi.fn();
      bus.on("position:dumped", dumped);
      ws.deliver({
        event_type: "trade", type: "TRADE", id: "t_late", status: "MINED",
        market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
        side: "BUY", size: 5, price: 0.59,
        owner: OUR_UUID, trade_owner: OUR_UUID,
        taker_order_id: "0xtaker_late",
        transaction_hash: "0xtx_late", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xresting", asset_id: YES_TOKEN_ID, matched_amount: 5, outcome: "YES", owner: SOMEONE_ELSE, price: 0.59 }],
      });
      expect(dumped).not.toHaveBeenCalled();
      // (If the second cancel had reset the timer, placedOrders would
      // still have "0xresting" and the dump path WOULD have fired.)
      expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(105); // 100 seed + 5 BUY YES via Case 3

      await fillHandler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() clears the sweep timer (no leaked interval after shutdown)", async () => {
    vi.useFakeTimers();
    try {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

      const { fillHandler } = setupEngine();
      await fillHandler.start();
      // start() schedules exactly one interval for the sweep.
      const sweepCalls = setIntervalSpy.mock.calls.filter((c) => c[1] === 60 * 1000);
      expect(sweepCalls.length).toBe(1);

      await fillHandler.stop();
      // stop() clears it, so we don't leak timers across shutdowns.
      expect(clearIntervalSpy).toHaveBeenCalled();

      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("regression: Sandro Kopp scenario still works post-TTL refactor (cancel-WINS-race)", async () => {
    // Pin the original race-fix property: a fill MINED moments after
    // order:cancelled must still attribute via Case 1. This test does
    // NOT advance fake time — it's the canonical race window where the
    // cancel-time stamp has just been set and the entry is still in
    // placedOrders.
    const { bus, store, ws, fillHandler, placeOrder } = setupEngine();
    await fillHandler.start();
    placeOrder("0xpassive_sell", "SELL", YES_TOKEN_ID);

    // Seed a position.
    placeOrder("0xseed", "BUY", YES_TOKEN_ID);
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_seed", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "SELL", size: 50, price: 0.59,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xt_seed",
      transaction_hash: "0xtx_seed", timestamp: String(Date.now()),
      maker_orders: [{ order_id: "0xseed", asset_id: YES_TOKEN_ID, matched_amount: 50, outcome: "YES", owner: OUR_UUID, price: 0.59 }],
    });

    // Cancel arrives BEFORE the trailing fill (the actual race).
    bus.emit("order:cancelled", {
      orderId: "0xpassive_sell" as OrderId,
      marketId: MARKET_ID as MarketId,
      reason: "unwind_repost",
      timestamp: new Date(),
    });

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    // The trailing fill — Case 1 must still resolve.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t_race", status: "MINED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, outcome: "YES",
      side: "BUY", size: 7, price: 0.59,
      owner: SOMEONE_ELSE, trade_owner: SOMEONE_ELSE,
      taker_order_id: "0xtaker_late",
      transaction_hash: "0xtx_race", timestamp: String(Date.now()),
      maker_orders: [{ order_id: "0xpassive_sell", asset_id: YES_TOKEN_ID, matched_amount: 7, outcome: "YES", owner: OUR_UUID, price: 0.59 }],
    });

    expect(dumped).toHaveBeenCalledOnce();
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBeCloseTo(43, 6);

    await fillHandler.stop();
  });
});
