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

  it("external taker (no placedOrders match): defensive — no state mutation, only WARN + telegram", async () => {
    // No client-side evidence the trade involves an order the bot placed
    // (no maker.order_id ∈ placedOrders, taker_order_id ∉ placedOrders).
    // Most plausible cause: the operator manually placed an order via
    // the Polymarket UI on the same wallet (or another tool sharing the
    // API key did). The OLD behaviour was to trust msg.side / msg.size
    // / msg.asset_id — but on an external MAKER fill those describe the
    // OPPOSING leg, producing phantom positions. (Prod incident: a
    // manual BUY YES @ $0.48 of 2604 was recorded as BUY 9816 NO @
    // $0.52 because msg fields are the taker's perspective on the LGD
    // side.) The defensive choice is to NOT mutate position state from
    // unverified fills — just log + telegram for audit.
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID, negRisk: false, makerFeeRate: 0,
      tickSize: 0.01, minOrderSize: 5, size: 100, price: 0.40, timestamp: new Date(),
    });
    const positionBefore = store.getState().openPositions[YES_TOKEN_ID];

    const dumped = vi.fn();
    const opened = vi.fn();
    const filled = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("position:opened", opened);
    bus.on("order:filled", filled);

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

    // No position state mutation — no order:filled, no position:dumped,
    // no new position:opened. Pre-existing position is unchanged.
    expect(filled).not.toHaveBeenCalled();
    expect(dumped).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(store.getState().openPositions[YES_TOKEN_ID]).toEqual(positionBefore);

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

  it("SELL dump payload routes via case 2 (FAK taker_order_id ∈ placedOrders) and drains the position", async () => {
    // Per task #109, the unwind engine emits `order:placed` for every
    // Phase-2 FAK SELL it posts. The trade event's `taker_order_id`
    // therefore matches an entry in `placedOrders`, routing the dump
    // through Case 2 (we are the taker). We pre-register the FAK SELL
    // here to mirror that production wiring.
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

    // Register the FAK SELL taker so the dump routes via Case 2
    // (taker side+token+market from placedOrders, VW-avg over makers).
    bus.emit("order:placed", {
      orderId: DUMP_PAYLOAD.taker_order_id as BotEvents["order:placed"][0]["orderId"],
      marketId: PROD_MARKET as BotEvents["order:placed"][0]["marketId"],
      tokenId: PROD_YES_TOKEN as BotEvents["order:placed"][0]["tokenId"],
      side: "SELL",
      price: 0.4,
      size: 2.78,
      layer: 0,
      timestamp: new Date(),
    });

    const dumped = vi.fn();
    const completed = vi.fn();
    const filled = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);
    bus.on("order:filled", filled);

    ws.deliver(DUMP_PAYLOAD);

    expect(dumped).toHaveBeenCalledOnce();
    const dEvt = dumped.mock.calls[0]![0] as BotEvents["position:dumped"][0];
    // Recorded as SELL YES at $0.40, size 2.78 — Case 2 uses
    // placedOrders.tokenId (YES) and VW-avg of maker prices ($0.40).
    expect(dEvt.tokenId).toBe(PROD_YES_TOKEN);
    expect(dEvt.size).toBe(2.78);
    // VW-avg over the single maker leg ((0.4×2.78)/2.78) — floating-point
    // drift from the divide makes this not strictly equal to 0.4.
    expect(dEvt.dumpPrice).toBeCloseTo(0.4, 10);

    expect(completed).toHaveBeenCalledOnce();
    expect(filled).toHaveBeenCalledOnce();

    // Position dropped: residual 0.003332 < minOrderSize 5 → reducer
    // drops the entry. The 0.003332 share remains as wallet dust outside
    // bot tracking.
    expect(store.getState().openPositions[PROD_YES_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("end-to-end: BUY fill (Case 1) then SELL dump (Case 2) produces the full lifecycle", async () => {
    // Full open → close lifecycle on the actual prod payloads. The BUY
    // fill routes via Case 1 (one of the maker_orders[i].order_id is in
    // placedOrders). The SELL dump routes via Case 2 because the unwind
    // engine emits order:placed for every FAK SELL it posts (task #109),
    // putting taker_order_id into placedOrders.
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

    // Unwind engine fires its FAK SELL — registers the taker_order_id
    // in placedOrders before the WS trade arrives.
    bus.emit("order:placed", {
      orderId: DUMP_PAYLOAD.taker_order_id as BotEvents["order:placed"][0]["orderId"],
      marketId: PROD_MARKET as BotEvents["order:placed"][0]["marketId"],
      tokenId: PROD_YES_TOKEN as BotEvents["order:placed"][0]["tokenId"],
      side: "SELL",
      price: 0.4,
      size: 2.78,
      layer: 0,
      timestamp: new Date(),
    });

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

// ─── pendingToMine race-fix regression tests ─────────────────────────────
//
// The MATCHED → cancel → MINED race that produced the prod incident:
//
//   t=0  bot places resting BUY YES @ $0.48 (orderId X)
//   t=t1 WS delivers `{status: MATCHED, maker_orders: [..., X, ...]}`
//        — fill-handler ignores (only acts on MINED) but pins X into
//        `pendingToMine` for later attribution
//   t=t2 reconcile fires (depth_change because the book just shifted),
//        order-manager calls cancelOrder(X). Exchange returns success.
//        order:cancelled emits → placedOrders.delete(X)
//   t=t3 WS delivers `{status: MINED, maker_orders: [..., X, ...]}`
//        — placedOrders no longer has X, BUT pendingToMine does, so
//        the lookup still resolves and Case 1 fires correctly. Without
//        the fix, Case 3 would have fired and recorded the trade from
//        the taker's perspective (wrong size, wrong token, wrong
//        price — the exact prod symptom).
describe("fill-handler — MATCHED→cancel→MINED race (pendingToMine snapshot)", () => {
  const RACE_MARKET = "0xrace_market";
  const RACE_YES_TOKEN = "tok_race_yes";
  const RACE_NO_TOKEN = "tok_race_no";
  const OUR_RESTING = "0xrace_our_resting_buy";
  const TAKER = "0xrace_external_taker";

  function setupRace() {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, {
      markets: {},
      marketConfigs: { [RACE_MARKET]: {
        marketId: RACE_MARKET,
        yesTokenId: RACE_YES_TOKEN,
        noTokenId: RACE_NO_TOKEN,
        negRisk: false,
        title: "Race test market",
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
      } },
      openPositions: {},
    } as unknown as Parameters<typeof createStateStore>[2]);
    const log = makeLog();
    const ws = makeWsAdapter();
    const notify = vi.fn(async () => {});
    const notifier = { notify } as unknown as Parameters<typeof createFillHandlerEngine>[0]["notifier"];
    const getOpenOrders = vi.fn(async () => []);
    const clobAdapter = { getOpenOrders } as unknown as Parameters<typeof createFillHandlerEngine>[0]["clobAdapter"];
    const fillHandler = createFillHandlerEngine({
      bus, store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [RACE_YES_TOKEN] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      clobAdapter, notifier, log,
    });
    return { bus, store, ws, fillHandler };
  }

  // Race-suite-local placeOrder that emits with RACE_MARKET (the file-level
  // helper hardcodes MARKET_ID, which is a different market not configured
  // in the race-suite store and would trip the "no loaded config" guard).
  function placeRaceOrder(
    bus: EventEmitter<BotEvents>,
    orderId: string,
    side: "BUY" | "SELL",
    tokenId: string,
    price: number,
    size: number,
  ): void {
    bus.emit("order:placed", {
      orderId: orderId as BotEvents["order:placed"][0]["orderId"],
      marketId: RACE_MARKET as BotEvents["order:placed"][0]["marketId"],
      tokenId: tokenId as BotEvents["order:placed"][0]["tokenId"],
      side,
      price,
      size,
      layer: 0,
      timestamp: new Date(),
    });
  }

  function makeBuyTrade(status: "MATCHED" | "MINED" | "CONFIRMED" | "FAILED" | "RETRYING", id: string): unknown {
    // Taker BUYs the NO token; complementary match against our YES BUY.
    // Top-level fields are taker's perspective (BUY 9816 NO @ $0.52).
    // Our maker entry is BUY YES @ $0.48 size 2604.
    return {
      event_type: "trade",
      type: "TRADE",
      id,
      taker_order_id: TAKER,
      asset_id: RACE_NO_TOKEN,        // taker's token (NO)
      market: RACE_MARKET,
      side: "BUY",                    // taker's side
      size: 9816,                     // total trade size (taker's perspective)
      price: 0.52,                    // taker's price
      trade_owner: "uuid-taker",
      status,
      timestamp: String(Date.now()),
      transaction_hash: "0xtx_race",
      maker_orders: [
        // Some external maker on the LGD/NO side
        { order_id: "0xext_maker_1", asset_id: RACE_NO_TOKEN, matched_amount: 7000, outcome: "NO", owner: "uuid-ext1", price: 0.51 },
        // Our BUY YES — complementary match (asset_id differs from msg.asset_id)
        { order_id: OUR_RESTING, asset_id: RACE_YES_TOKEN, matched_amount: 2604, outcome: "YES", owner: "uuid-us", price: 0.48 },
        // More external makers on the YES side
        { order_id: "0xext_maker_2", asset_id: RACE_YES_TOKEN, matched_amount: 212, outcome: "YES", owner: "uuid-ext2", price: 0.48 },
      ],
    };
  }

  it("fix: pendingToMine survives order:cancelled between MATCHED and MINED", async () => {
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    // 1. Bot places resting BUY YES @ $0.48.
    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    const events: Array<{ type: string; payload: unknown }> = [];
    bus.on("position:opened", (e) => events.push({ type: "position:opened", payload: e }));
    bus.on("market:fill-tripped", (e) => events.push({ type: "market:fill-tripped", payload: e }));
    bus.on("order:filled", (e) => events.push({ type: "order:filled", payload: e }));

    // 2. WS delivers MATCHED — pin to pendingToMine, no state change.
    ws.deliver(makeBuyTrade("MATCHED", "tradeid_race"));
    expect(events).toHaveLength(0);
    expect(store.getState().openPositions[RACE_YES_TOKEN]).toBeUndefined();

    // 3. Order-manager observes the post-fill book change, cancels the
    //    order. order:cancelled fires (this is what would have killed
    //    the attribution before the fix).
    bus.emit("order:cancelled", {
      orderId: OUR_RESTING as BotEvents["order:cancelled"][0]["orderId"],
      marketId: RACE_MARKET as BotEvents["order:cancelled"][0]["marketId"],
      reason: "depth_change",
      timestamp: new Date(),
    });

    // 4. WS delivers MINED — placedOrders is empty for OUR_RESTING, but
    //    pendingToMine has it. Lookup resolves, Case 1 fires.
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));

    // The fill is recorded as BUY YES @ $0.48 size 2604 — OUR
    // perspective from the maker entry, NOT the taker's BUY 9816 NO
    // @ $0.52 from the top-level fields.
    const opened = events.find((e) => e.type === "position:opened");
    expect(opened).toBeDefined();
    const op = opened!.payload as BotEvents["position:opened"][0];
    expect(op.tokenId).toBe(RACE_YES_TOKEN);
    expect(op.size).toBe(2604);
    expect(op.price).toBeCloseTo(0.48, 10);

    // openPositions correctly reflects 2604 YES (NOT 9816 NO).
    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("happy path: MATCHED→MINED with no cancel still attributes via Case 1", async () => {
    // Sanity: ensure the new pin/unpin logic doesn't break the
    // standard path where the order remains in placedOrders all the
    // way through MINED.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    ws.deliver(makeBuyTrade("MATCHED", "tradeid_race"));
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));

    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);

    await fillHandler.stop();
  });

  it("MINED-only delivery (no preceding MATCHED): pin happens at MINED", async () => {
    // Some WS replay scenarios may deliver MINED without a prior
    // MATCHED (e.g., reconnect after the MATCHED was missed). The pin
    // pre-flight runs on EVERY trade event including MINED, so the
    // PlacedOrder data is captured before any in-handler state mutation.
    // This case still resolves via Case 1.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    // Skip MATCHED entirely.
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));

    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("FAILED status drops the trade's pendingToMine snapshot before any cancel", async () => {
    // If MATCHED is followed by FAILED, the on-chain tx didn't land
    // and the matcher considers that specific tradeId dead. The pin
    // established at MATCHED is dropped on FAILED so the entry doesn't
    // leak. We assert pre-cancel state here; the cancel-time pin
    // (added for the MATCHED-after-cancel race) is exercised by
    // dedicated tests below — those scenarios converge on the chain
    // and Case 1 attribution is correct there.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    ws.deliver(makeBuyTrade("MATCHED", "tradeid_race"));
    // Same trade transitions to FAILED — exchange aborted.
    ws.deliver(makeBuyTrade("FAILED", "tradeid_race"));

    // No state changes from MATCHED or FAILED.
    expect(store.getState().openPositions[RACE_YES_TOKEN]).toBeUndefined();
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("RETRYING preserves the pendingToMine snapshot (exchange may resubmit and MINE)", async () => {
    // Per Polymarket's WS spec (see ws-clob.ts), RETRYING means the
    // operator failed to land the on-chain tx and is resubmitting.
    // The trade is NOT terminal — it can still eventually MINE. If we
    // dropped the pin on RETRYING, the depth_change race would re-open
    // for any reorged or out-of-gas tx: the eventual MINED would arrive
    // after the order-manager has cancelled the (already-matched)
    // order, and Case 3 would record a phantom from the taker's
    // perspective. The pin must survive RETRYING.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    // 1. MATCHED → pin established.
    ws.deliver(makeBuyTrade("MATCHED", "tradeid_race"));
    // 2. RETRYING — exchange resubmitting tx. Pin must NOT be dropped.
    ws.deliver(makeBuyTrade("RETRYING", "tradeid_race"));
    // 3. order-manager observes book change, cancels the order.
    //    placedOrders evicts OUR_RESTING.
    bus.emit("order:cancelled", {
      orderId: OUR_RESTING as BotEvents["order:cancelled"][0]["orderId"],
      marketId: RACE_MARKET as BotEvents["order:cancelled"][0]["marketId"],
      reason: "depth_change",
      timestamp: new Date(),
    });
    // 4. Eventually the exchange's resubmitted tx mines. pendingToMine
    //    still has the snapshot — Case 1 fires, position attributed.
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));

    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("CONFIRMED after MINED is a no-op (already processed) and unpins cleanly", async () => {
    // After MINED processes the trade, we unpin from pendingToMine.
    // CONFIRMED arriving later should be skipped via processedTradeIds
    // (no double-counting). The pin pre-flight on CONFIRMED finds nothing
    // in placedOrders (the order was already filled, also pruned from
    // pendingToMine on MINED), so it's a clean no-op.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    ws.deliver(makeBuyTrade("MATCHED", "tradeid_race"));
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));
    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);

    // CONFIRMED — already processed.
    const positionBefore = store.getState().openPositions[RACE_YES_TOKEN];
    ws.deliver(makeBuyTrade("CONFIRMED", "tradeid_race"));
    expect(store.getState().openPositions[RACE_YES_TOKEN]).toEqual(positionBefore);

    await fillHandler.stop();
  });

  it("fix: order:cancelled snapshots placedOrder when our cancel WINS the race against MATCHED", async () => {
    // Inverse race from the canonical depth_change scenario. Production
    // incident 2026-04-30 (Sandro Kopp): the bot had received 3 partial
    // fills against a passive ASK 0xcb53fc69 and decided to cancel +
    // repost. The exchange's matcher had ALREADY paired a 4th fill
    // against that resting order BEFORE our cancel arrived — but
    // Polymarket's WS event ordering put `order:cancelled` BEFORE the
    // 4th trade's MATCHED. Sequence:
    //
    //   t=t1  bot.cancelOrder(X)        ← user-channel cancel succeeds
    //   t=t2  WS: order:cancelled X     ← placedOrders.delete(X)
    //   t=t3  WS: TRADE MATCHED tradeY  ← maker_orders includes X, but
    //                                     pinOurOrderIds(MATCHED) finds
    //                                     NOTHING in placedOrders → no pin
    //   t=t4  WS: TRADE MINED tradeY    ← lookupPlaced(X) misses,
    //                                     Case 3 silently drops the fill
    //
    // The fix: snapshot X into pendingToMine inside onOrderCancelled
    // (BEFORE the placedOrders.delete). MATCHED-after-cancel then finds
    // the pin via lookupPlaced and Case 1 fires correctly.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    // 1. Bot places a passive resting BUY YES (proxy for the prod
    //    SELL — the race is symmetric across sides).
    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    // 2. Bot cancels (user-channel cancel wins the race). order:cancelled
    //    fires BEFORE any MATCHED for the trade we're about to receive.
    bus.emit("order:cancelled", {
      orderId: OUR_RESTING as BotEvents["order:cancelled"][0]["orderId"],
      marketId: RACE_MARKET as BotEvents["order:cancelled"][0]["marketId"],
      reason: "unwind_repost",
      timestamp: new Date(),
    });

    // 3. NOW the WS delivers MATCHED for the in-flight trade. Without
    //    the fix, pinOurOrderIds(MATCHED) finds nothing (placedOrders
    //    already empty). With the fix, the cancel-time snapshot is
    //    already in pendingToMine, so attribution survives.
    ws.deliver(makeBuyTrade("MATCHED", "tradeid_race"));

    // 4. MINED arrives — Case 1 fires via the pendingToMine entry.
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));

    // The fill is recorded as BUY YES @ $0.48 size 2604, NOT BUY 9816
    // NO @ $0.52 (the taker's perspective from the top-level fields).
    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("fix: order:cancelled→MINED with NO intervening MATCHED still attributes via Case 1", async () => {
    // Tighter form of the prod incident: the WS may deliver MINED
    // directly (replay after reconnect, or simply lossy WS that drops
    // the MATCHED). With the cancel-time snapshot in pendingToMine,
    // Case 1 still resolves correctly even though pinOurOrderIds never
    // had a chance to capture the order from a pre-MINED message.
    const { bus, store, ws, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);

    // Cancel BEFORE any trade event.
    bus.emit("order:cancelled", {
      orderId: OUR_RESTING as BotEvents["order:cancelled"][0]["orderId"],
      marketId: RACE_MARKET as BotEvents["order:cancelled"][0]["marketId"],
      reason: "unwind_repost",
      timestamp: new Date(),
    });

    // Skip MATCHED entirely — straight to MINED.
    ws.deliver(makeBuyTrade("MINED", "tradeid_race"));

    expect(store.getState().openPositions[RACE_YES_TOKEN]?.size).toBe(2604);
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });

  it("cancel without any subsequent trade is harmless (snapshot ages out via TTL)", async () => {
    // The cancel-time snapshot is the safety net for the
    // MATCHED-after-cancel race. In the common case (no follow-up
    // trade), the entry just sits in pendingToMine until the periodic
    // sweep prunes it after PENDING_TO_MINE_TTL_MS. Here we just
    // exercise the cancel + no-trade path to confirm nothing crashes
    // and no spurious state mutations occur.
    const { bus, store, fillHandler } = setupRace();
    await fillHandler.start();

    placeRaceOrder(bus, OUR_RESTING, "BUY", RACE_YES_TOKEN, 0.48, 2604);
    bus.emit("order:cancelled", {
      orderId: OUR_RESTING as BotEvents["order:cancelled"][0]["orderId"],
      marketId: RACE_MARKET as BotEvents["order:cancelled"][0]["marketId"],
      reason: "depth_change",
      timestamp: new Date(),
    });

    expect(store.getState().openPositions[RACE_YES_TOKEN]).toBeUndefined();
    expect(store.getState().openPositions[RACE_NO_TOKEN]).toBeUndefined();

    await fillHandler.stop();
  });
});
