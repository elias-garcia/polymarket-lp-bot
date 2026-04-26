/**
 * Wallet-level fill-handler tests.
 *
 * The fill-handler now listens to the user-channel WebSocket and routes
 * every CONFIRMED trade event to one of two paths:
 *
 *   BUY  → market:phase-changed (→FILL_TRIPPED) + market:fill-tripped
 *          + position:opened + order:filled
 *   SELL → position:dumped + lp:dump-completed + order:filled
 *
 * The disambiguation is structural:
 *   - If `maker_orders[i].owner === trade_owner` for any maker, we were a
 *     maker (our resting order was matched). Our side is the OPPOSITE of
 *     the trade's `side` (the trade direction is the taker's; the maker
 *     takes the other side).
 *   - Otherwise we were the taker. Our side is the trade's `side`.
 *
 * MATCHED, MINED, RETRYING, FAILED are all silently ignored — only
 * CONFIRMED produces fills. This eliminates the entire "match but never
 * settled" failure mode that the old MATCHED-MINED-CONFIRMED state
 * machine had to defend against.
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
const OUR_OWNER = "uuid-us";
const SOMEONE_ELSE = "uuid-other";

const CONFIG = {
  tickIntervalMs: 1000,
} as unknown as Config;

function makeMarketConfig() {
  return {
    marketId: MARKET_ID,
    yesTokenId: YES_TOKEN_ID,
    noTokenId: "tok_no",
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

function setupEngine() {
  const bus = new EventEmitter<BotEvents>();
  const store = createStateStore(bus, CONFIG, buildInitialState());
  const log = makeLog();
  const ws = makeWsAdapter();

  const fillHandler = createFillHandlerEngine({
    bus,
    store,
    wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
    auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
    log,
  });

  return { bus, store, ws, fillHandler };
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("fill-handler — wallet-level CONFIRMED-only routing", () => {
  it("BUY (we are a MAKER): trade.side=SELL → our side=BUY → position:opened + market:fill-tripped", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    const events: Array<keyof BotEvents> = [];
    bus.on("position:opened", () => events.push("position:opened"));
    bus.on("market:fill-tripped", () => events.push("market:fill-tripped"));
    bus.on("order:filled", () => events.push("order:filled"));

    // Someone took our resting BUY (we're a maker, our orderId in maker_orders).
    // trade.side = "SELL" because the taker sold to us; our side is the inverse.
    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t1",
      status: "CONFIRMED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "SELL",
      size: 100,
      price: 0.40,
      trade_owner: OUR_OWNER,
      taker_order_id: "0xtaker",
      transaction_hash: "0xtx_buy",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_resting_buy", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_OWNER, price: 0.40 },
      ],
    });

    // Reducer is synchronous; events fire synchronously in EventEmitter3.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.avgFillPrice).toBeCloseTo(0.40);
    expect(events).toEqual(expect.arrayContaining(["order:filled", "position:opened", "market:fill-tripped"]));

    await fillHandler.stop();
  });

  it("SELL (we are a MAKER): trade.side=BUY → our side=SELL → position:dumped + lp:dump-completed", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    // Seed an existing position so the SELL has cost basis.
    bus.emit("position:opened", {
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      negRisk: false,
      makerFeeRate: 0,
      tickSize: 0.01,
      minOrderSize: 5,
      size: 100,
      price: 0.40,
      timestamp: new Date(),
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(100);

    const dumped = vi.fn();
    const completed = vi.fn();
    bus.on("position:dumped", dumped);
    bus.on("lp:dump-completed", completed);

    // Someone bought from our resting SELL — trade.side = "BUY" (taker's side),
    // we're a maker → our side = "SELL".
    ws.deliver({
      event_type: "trade",
      type: "TRADE",
      id: "t2",
      status: "CONFIRMED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "BUY",
      size: 60,
      price: 0.45,
      trade_owner: OUR_OWNER,
      taker_order_id: "0xtaker_buyer",
      transaction_hash: "0xtx_sell",
      timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_resting_sell", asset_id: YES_TOKEN_ID, matched_amount: 60, outcome: "YES", owner: OUR_OWNER, price: 0.45 },
      ],
    });

    expect(dumped).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0]![0]).toMatchObject({
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      size: 60,
      dumpPrice: 0.45,
      // entry $0.40, dump $0.45 — favorable exit, spreadCost clamps to 0.
      spreadCost: 0,
    });
    // Reducer drops the position when remaining size dips below dust.
    // 100 → 40 left after dumping 60.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(40);

    await fillHandler.stop();
  });

  it("SELL spreadCost > 0 when dump price < avg entry (adverse exit)", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID, negRisk: false, makerFeeRate: 0,
      tickSize: 0.01, minOrderSize: 5, size: 100, price: 0.50, timestamp: new Date(),
    });

    const completed = vi.fn();
    bus.on("lp:dump-completed", completed);

    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t3", status: "CONFIRMED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "BUY",
      size: 100, price: 0.45, trade_owner: OUR_OWNER, taker_order_id: "0xtkr",
      transaction_hash: "0xadverse", timestamp: String(Date.now()),
      maker_orders: [{ order_id: "0xrest", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_OWNER, price: 0.45 }],
    });

    expect(completed.mock.calls[0]![0]).toMatchObject({
      dumpPrice: 0.45,
      // entry 0.50, dump 0.45, size 100 → (0.50 - 0.45) * 100 = 5.0
      spreadCost: expect.closeTo(5.0, 5),
    });
    void store;
    await fillHandler.stop();
  });

  it("TAKER fill: maker_orders are all OTHER users → we are the taker, our side = trade.side", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    const opened = vi.fn();
    bus.on("position:opened", opened);

    // We submitted a taker BUY (e.g., crossed the spread). maker_orders are
    // counterparties, none owned by us → fill-handler treats us as the taker.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t4", status: "CONFIRMED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "BUY",
      size: 50, price: 0.42, trade_owner: OUR_OWNER, taker_order_id: "0xour_taker_buy",
      transaction_hash: "0xtkr_buy", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xother_seller", asset_id: YES_TOKEN_ID, matched_amount: 50, outcome: "YES", owner: SOMEONE_ELSE, price: 0.42 },
      ],
    });

    expect(opened).toHaveBeenCalledOnce();
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(50);

    await fillHandler.stop();
  });

  it("non-CONFIRMED statuses (MATCHED, MINED, FAILED, RETRYING) produce NO state changes", async () => {
    const { bus, store, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    const opened = vi.fn();
    const dumped = vi.fn();
    const filled = vi.fn();
    bus.on("position:opened", opened);
    bus.on("position:dumped", dumped);
    bus.on("order:filled", filled);

    for (const status of ["MATCHED", "MINED", "FAILED", "RETRYING"]) {
      ws.deliver({
        event_type: "trade", type: "TRADE", id: `t-${status}`, status,
        market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "SELL",
        size: 100, price: 0.40, trade_owner: OUR_OWNER, taker_order_id: "0xt",
        transaction_hash: "0xignored", timestamp: String(Date.now()),
        maker_orders: [{ order_id: "0xrest", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_OWNER, price: 0.40 }],
      });
    }

    expect(opened).not.toHaveBeenCalled();
    expect(dumped).not.toHaveBeenCalled();
    expect(filled).not.toHaveBeenCalled();
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await fillHandler.stop();
  });

  it("multi-maker fill: aggregates our maker entries to a volume-weighted price", async () => {
    const { bus, ws, fillHandler } = setupEngine();
    await fillHandler.start();

    const opened = vi.fn();
    bus.on("position:opened", opened);

    // A taker swept three of our resting orders at three different prices.
    // Two of the maker entries are us, one is someone else.
    ws.deliver({
      event_type: "trade", type: "TRADE", id: "t5", status: "CONFIRMED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "SELL",
      size: 250, price: 0.41, trade_owner: OUR_OWNER, taker_order_id: "0xt",
      transaction_hash: "0xmm", timestamp: String(Date.now()),
      maker_orders: [
        { order_id: "0xour_a", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_OWNER,    price: 0.40 },
        { order_id: "0xother", asset_id: YES_TOKEN_ID, matched_amount:  50, outcome: "YES", owner: SOMEONE_ELSE, price: 0.41 },
        { order_id: "0xour_b", asset_id: YES_TOKEN_ID, matched_amount: 100, outcome: "YES", owner: OUR_OWNER,    price: 0.42 },
      ],
    });

    // Aggregated across our two entries: 100@0.40 + 100@0.42 = 200 tokens at
    // (40 + 42) / 200 = 0.41.
    expect(opened).toHaveBeenCalledOnce();
    const e = opened.mock.calls[0]![0] as BotEvents["position:opened"][0];
    expect(e.size).toBe(200);
    expect(e.price).toBeCloseTo(0.41, 5);

    await fillHandler.stop();
  });
});
