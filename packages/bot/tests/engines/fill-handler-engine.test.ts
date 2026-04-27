/**
 * Fill-handler tests — placedOrders-routed, MINED-only.
 *
 * The fill-handler subscribes to `order:placed` to track every order
 * the bot has POSTed during the run, then disambiguates each MINED
 * trade event by orderId:
 *
 *   1. maker_orders[].order_id ∈ placedOrders → we were a MAKER. Use
 *      the side+tokenId we recorded at place-time (do NOT trust
 *      msg.side or msg.asset_id — those are the taker's, which on a
 *      negRisk complementary match diverge from ours).
 *   2. msg.taker_order_id ∈ placedOrders → we were a TAKER (Phase-2
 *      FAK). VW-avg over all maker legs.
 *   3. neither → external taker (manual UI sell). Trust msg.side
 *      directly because the taker's perspective IS ours.
 *
 * Acts on MINED only. Earlier statuses (MATCHED) can revert; later
 * (CONFIRMED) just adds latency. RETRYING/FAILED never settle.
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents } from "../../src/domain/events";
import { createFillHandlerEngine } from "../../src/engines/fill-handler-engine";
import { createStateStore } from "../../src/core/state";
import type { Config } from "../../src/domain/config";

// ─── Fixtures ────────────────────────────────────────────────────────────

const MARKET_ID = "0xmarket_a";
const YES_TOKEN_ID = "tok_yes";
const NO_TOKEN_ID = "tok_no";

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
  const notify = vi.fn(async () => {});
  const notifier = { notify } as unknown as Parameters<typeof createFillHandlerEngine>[0]["notifier"];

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
    notifier,
    log,
  });

  return { bus, store, ws, fillHandler, notify, getOpenOrders };
}

function placeOrder(
  bus: EventEmitter<BotEvents>,
  orderId: string,
  side: "BUY" | "SELL",
  tokenId: string,
  price = 0.5,
  size = 100,
): void {
  bus.emit("order:placed", {
    orderId: orderId as BotEvents["order:placed"][0]["orderId"],
    marketId: MARKET_ID as BotEvents["order:placed"][0]["marketId"],
    tokenId: tokenId as BotEvents["order:placed"][0]["tokenId"],
    side,
    price,
    size,
    layer: 0,
    timestamp: new Date(),
  });
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("fill-handler — placedOrders-routed, MINED-only", () => {
  it("BUY (we are a MAKER): records using placedOrders side+tokenId, not msg.side", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    placeOrder(bus, "0xour_resting_buy", "BUY", YES_TOKEN_ID, 0.4, 100);

    const events: Array<keyof BotEvents> = [];
    bus.on("position:opened", () => events.push("position:opened"));
    bus.on("market:fill-tripped", () => events.push("market:fill-tripped"));
    bus.on("order:filled", () => events.push("order:filled"));

    // A taker hit our resting BUY. trade.side is the taker's perspective ("SELL"),
    // but our recorded side is BUY (from placedOrders).
    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t1",
      status: "MINED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "SELL",
      size: 100,
      price: 0.40,
      trade_owner: "uuid-taker",
      taker_order_id: "0xtaker",
      transaction_hash: "0xtx_buy",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_resting_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us", price: 0.40 },
      ],
    });

    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.avgFillPrice).toBeCloseTo(0.40);
    expect(events).toEqual(expect.arrayContaining(["order:filled", "position:opened", "market:fill-tripped"]));

    await fillHandler.stop();
  });

  it("BUY (we are a MAKER on negRisk complementary): records BUY YES @ our maker price, NOT 'BUY NO @ taker price'", async () => {
    // The Galatasaray-style production bug, with the realistic negRisk
    // wire shape: the trade event's TOP-LEVEL fields are entirely the
    // taker's perspective on a DIFFERENT market — different `market`,
    // different `asset_id`, different `side`, different `price`. The
    // only signal that the trade involves us is the `maker_orders[]`
    // entry whose `order_id` matches one we POSTed. Without
    // placedOrders the handler would attribute the fill to a foreign
    // market with the wrong config (negRisk flag, fee rate, tickSize).
    //
    // Pre-fix: owner-based filter returned [], handler routed to the
    // taker branch and emitted `BUY 100 NO @ $0.74` for `0xtaker_market`.
    // Post-fix: orderId match wins; the recorded marketId, tokenId,
    // side, and price all come from placedOrders.
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    placeOrder(bus, "0xour_buy_yes", "BUY", YES_TOKEN_ID, 0.26, 100);

    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t_negrisk",
      status: "MINED",
      // Taker's market — DIFFERENT from MARKET_ID. The marketConfig
      // stored at MARKET_ID won't be reachable via `msg.market`.
      market: "0xtaker_market_complementary",
      asset_id: NO_TOKEN_ID,
      side: "BUY",
      size: 100,
      price: 0.74,
      trade_owner: "uuid-taker",
      taker_order_id: "0xtkr_negrisk",
      transaction_hash: "0xtx_negrisk",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy_yes", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us", price: 0.26 },
      ],
    });

    // Critical: position is on the YES token at $0.26 — NOT NO at $0.74.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.avgFillPrice).toBeCloseTo(0.26);
    expect(store.getState().openPositions[NO_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("SELL (we are a MAKER on a passive ASK): records SELL → position:dumped", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID, negRisk: false, makerFeeRate: 0,
      tickSize: 0.01, minOrderSize: 5, size: 100, price: 0.40, timestamp: new Date(),
    });
    placeOrder(bus, "0xour_passive_sell", "SELL", YES_TOKEN_ID, 0.45, 60);

    const dumped = vi.fn();
    const completed = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);

    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t2",
      status: "MINED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "BUY",
      size: 60,
      price: 0.45,
      trade_owner: "uuid-taker",
      taker_order_id: "0xtaker_buyer",
      transaction_hash: "0xtx_sell",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_passive_sell", asset_id: YES_TOKEN_ID, matched_amount: 60, outcome: "YES", owner: "uuid-us", price: 0.45 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0]![0]).toMatchObject({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID, size: 60, dumpPrice: 0.45,
      // entry $0.40, dump $0.45 — favorable, spreadCost clamps to 0.
      spreadCost: 0,
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(40);

    await fillHandler.stop();
  });

  it("TAKER (Phase-2 FAK): VW-avg over all maker legs, side from placedOrders", async () => {
    const { bus, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID, negRisk: false, makerFeeRate: 0,
      tickSize: 0.01, minOrderSize: 5, size: 100, price: 0.50, timestamp: new Date(),
    });
    // Bot's FAK SELL — recorded as our taker order.
    placeOrder(bus, "0xour_fak_sell", "SELL", YES_TOKEN_ID, 0.42, 100);

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t_fak",
      status: "MINED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "SELL",
      size: 100,
      price: 0.435,
      trade_owner: "uuid-us-as-taker",
      taker_order_id: "0xour_fak_sell",
      transaction_hash: "0xtx_fak",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xmkr_a", asset_id: YES_TOKEN_ID, matched_amount: 60, outcome: "YES", owner: "uuid-other", price: 0.45 },
        { order_id: "0xmkr_b", asset_id: YES_TOKEN_ID, matched_amount: 40, outcome: "YES", owner: "uuid-other", price: 0.42 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    const evt = dumped.mock.calls[0]![0] as BotEvents["position:dumped"][0];
    expect(evt.size).toBe(100);
    // VW-avg: (60×0.45 + 40×0.42) / 100 = (27 + 16.8) / 100 = 0.438
    expect(evt.dumpPrice).toBeCloseTo(0.438, 5);

    await fillHandler.stop();
  });

  it("external taker (no placedOrders match): records using msg.side", async () => {
    // The manual-UI-sell path. The user sold their YES position via the
    // Polymarket web UI; the trade arrives on the user channel because
    // it's our API key, but no `order:placed` was emitted (the bot
    // didn't post the order). Trust msg.side: taker's perspective IS
    // ours when we're the taker.
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID, negRisk: false, makerFeeRate: 0,
      tickSize: 0.01, minOrderSize: 5, size: 100, price: 0.40, timestamp: new Date(),
    });

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t_external",
      status: "MINED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "SELL",
      size: 100,
      price: 0.42,
      trade_owner: "uuid-us-as-taker",
      taker_order_id: "0xui_taker_order",
      transaction_hash: "0xtx_ui",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xother_resting", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-other", price: 0.42 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    const evt = dumped.mock.calls[0]![0] as BotEvents["position:dumped"][0];
    expect(evt.size).toBe(100);
    expect(evt.dumpPrice).toBe(0.42);
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("dedup: same MINED tradeId delivered twice produces one position:opened", async () => {
    const { bus, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    placeOrder(bus, "0xour_buy", "BUY", YES_TOKEN_ID, 0.4, 100);
    const opened = vi.fn();
    bus.on("position:opened", opened);

    const tradeMsg = {
      event_type: "trade",
      type: "TRADE",
      id: "t_dup",
      status: "MINED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "SELL",
      size: 100,
      price: 0.40,
      trade_owner: "uuid-taker",
      taker_order_id: "0xtkr",
      transaction_hash: "0xtx_dup",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us", price: 0.40 },
      ],
    };

    ws.deliver(tradeMsg);
    ws.deliver(tradeMsg);
    expect(opened).toHaveBeenCalledOnce();

    await fillHandler.stop();
  });

  it("non-MINED statuses (MATCHED, CONFIRMED, RETRYING, FAILED) produce NO state changes", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    placeOrder(bus, "0xour_buy", "BUY", YES_TOKEN_ID, 0.4, 100);
    const opened = vi.fn();
    const dumped = vi.fn();
    const filled = vi.fn();
    bus.on("position:opened", opened);
    bus.on("position:dumped", dumped);
    bus.on("order:filled", filled);

    // Note: CONFIRMED is now considered "post-MINED" and is filtered out;
    // we only act on the earliest on-chain status (MINED) to reduce latency.
    for (const status of ["MATCHED", "CONFIRMED", "FAILED", "RETRYING"]) {
      ws.deliver({
        event_type: "trade", type: "TRADE", id: `t-${status}`, status,
        market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "SELL",
        size: 100, price: 0.40, trade_owner: "uuid-taker", taker_order_id: "0xt",
        transaction_hash: "0xignored", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xour_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: "uuid-us", price: 0.40 }],
      });
    }

    expect(opened).not.toHaveBeenCalled();
    expect(dumped).not.toHaveBeenCalled();
    expect(filled).not.toHaveBeenCalled();
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("raw WS payload telegram fires once per MINED trade only (not on MATCHED/CONFIRMED, not on duplicates)", async () => {
    const { ws, fillHandler, notify } = setupEngine();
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
    expect(notify).toHaveBeenCalledTimes(1);
    const sent = (notify.mock.calls as unknown as Array<[string]>)[0]![0];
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
    expect(notify).toHaveBeenCalledTimes(1);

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
    // only thing that should put this orderId in placedOrders.
    bus.emit; // no-op reference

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
    const { bus, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    placeOrder(bus, "0xour_a", "BUY", YES_TOKEN_ID, 0.4, 100);
    placeOrder(bus, "0xour_b", "BUY", YES_TOKEN_ID, 0.42, 100);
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
});
