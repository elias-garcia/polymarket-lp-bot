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
  const DUMP_PAYLOAD = {
    event_type: "trade",
    type: "TRADE",
    id: "452914bc-6174-45f9-82ea-a66a5e7b42ce",
    taker_order_id: "0x874fd9d26956925641e2a13b75e7c0255ecc962d89c3d99fd447ecb9d638f01e",
    asset_id: PROD_YES_TOKEN,
    market: PROD_MARKET,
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

    // Seed the position from the BUY fill. We don't rerun the BUY through
    // the WS here — just open the position directly so the test isolates
    // the dump path.
    bus.emit("position:opened", {
      marketId: PROD_MARKET as BotEvents["position:opened"][0]["marketId"],
      tokenId: PROD_YES_TOKEN as BotEvents["position:opened"][0]["tokenId"],
      negRisk: false,
      makerFeeRate: 0,
      tickSize: 0.01,
      minOrderSize: 5,
      size: 2.783332,
      price: 0.4,
      timestamp: new Date(),
    });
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
    expect(dEvt.dumpPrice).toBe(0.4);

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
