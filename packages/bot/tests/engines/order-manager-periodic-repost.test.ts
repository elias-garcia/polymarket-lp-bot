/**
 * Tests for the periodic cancel-and-repost feature in order-manager-engine.
 *
 * Root cause addressed:
 *   Polymarket's WS market channel does NOT broadcast cancels by other LPs.
 *   Our observed FIFO queue position at placement time silently degrades as
 *   the queue drains around us, increasing unwanted-fill probability over
 *   the order's lifetime.
 *
 * Fix: every `config.lp.periodicRepost.intervalMs` milliseconds, the order
 * manager cancels all resting LP orders for a market with reason "periodic".
 * The next reconcile tick re-places them at a fresh FIFO slot.
 *
 * Per-market deterministic offsets keep the fleet desynced (no thundering
 * herd) and avoid the `:00` second where reward snapshots are most likely.
 *
 * Tests:
 *   1. Timer fires after (interval + offset) ms → cancelMarketOrders called
 *      with the expected tokenId; `order:cancelled` event emitted with
 *      reason="periodic".
 *   2. Timer respects feature-disable: intervalMs=0 → no timer, no cancel.
 *   3. Timer stops when the market is removed (market:removed event).
 *   4. Timer stops when the market fill-trips (market:fill-tripped event).
 *   5. engine.stop() clears all pending periodic timers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents, LpSpreadCalculatedEvent, OrderCancelledEvent } from "../../src/domain/events";
import type { MarketState, BotState } from "../../src/domain/state";
import { initialMarketState, initialFillMetrics } from "../../src/domain/state";
import { createOrderManagerEngine } from "../../src/engines/order-manager-engine";
import type { BookSide } from "../../src/engines/data-feed-engine";
import type { Config } from "../../src/domain/config";
import type { ActiveOrder } from "../../src/domain/order";

// ─── Fixtures ────────────────────────────────────────────────────────────

const MARKET_ID = "0xperiodictest" as const;
const TOKEN_ID = "token_yes_periodic";

const LIVE_BOOK: BookSide = {
  bids: new Map([
    [0.50, 100_000],
    [0.49, 50_000],
  ]),
  asks: new Map([[0.51, 5_000], [0.52, 5_000]]),
};

function makeMarketConfig() {
  return {
    marketId: MARKET_ID,
    yesTokenId: TOKEN_ID,
    noTokenId: "token_no_periodic",
    negRisk: false,
    title: "Periodic repost test market",
    tickSize: 0.01,
    minOrderSize: 1,
    clobMinOrderSize: 1,
    rewardsMaxSpread: 0.05,
    ratePerDay: 100,
    competitiveness: 1.0,
    rewardScore: 100,
    maxPosition: 100_000,
    eventStartTime: null,
    eventSlug: null,
    outcomeYes: null,
    outcomeNo: null,
    volume24h: 10_000,
    bidVol24h: 0,
    askVol24h: 0,
    depthBidUsdc: 50_000,
    noQueueAheadUsdc: 0,
    shieldUsdcNo: 100,
    depthAskUsdc: 50_000,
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
    allocatedCapital: 1000,
  } as const;
}

function makeMarketState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.505,
    bestBid: 0.50,
    bestAsk: 0.51,
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
    ...overrides,
  };
}

/** Pre-existing resting BUY order at price=0.50 with a given size. */
function makeRestingOrder(size: number): Record<string, ActiveOrder> {
  return {
    "order_resting_periodic": {
      orderId: "order_resting_periodic" as ActiveOrder["orderId"],
      marketId: MARKET_ID as ActiveOrder["marketId"],
      tokenId: TOKEN_ID as ActiveOrder["tokenId"],
      side: "BUY",
      price: 0.50,
      size,
      layer: 0,
      placedAt: new Date(),
    },
  };
}

function makeBotState(hasRestingOrder: boolean): BotState {
  return {
    markets: {
      [MARKET_ID]: makeMarketState({
        activeOrders: hasRestingOrder ? makeRestingOrder(2000) : {},
      }),
    },
    marketConfigs: { [MARKET_ID]: makeMarketConfig() },
    openPositions: {},
  };
}

const STUB_SIGNED_ORDER = {
  salt: 1, maker: "0xmaker", signer: "0xsigner",
  taker: "0x0000000000000000000000000000000000000000",
  tokenId: TOKEN_ID, makerAmount: "50", takerAmount: "100",
  expiration: "0", nonce: "0", feeRateBps: "0",
  side: "BUY" as const, signatureType: 0, signature: "0xsig",
};

function buildConfig(intervalMs: number): Config {
  return {
    tickIntervalMs: 1000,
    lp: {
      depthShieldMultiplier: 0.001,
      depthShieldMinUsdc: 100,
      depthShieldTolerancePct: 0,
      periodicRepost: { intervalMs },
    },
    orderSizing: {
      totalCapital: 1000,
      bypassMinOrderSizeCheck: true,
      orderSizingTolerancePct: 0.1,
    },
    rewardScanner: {
      pollIntervalMs: 60_000,
      minRatePerDay: 10,
      maxActiveMarkets: 10,
    },
    risk: { maxNetExposure: 500_000, maxGrossExposure: 1_000_000 },
    api: {
      clobUrl: "https://clob.example.com",
      gammaUrl: "https://gamma.example.com",
      rewardsUrl: "https://rewards.example.com",
    },
    chain: {
      privateKey: "0x0000000000000000000000000000000000000000000000000000000000000001",
      chainId: 137,
      contracts: { ctfExchange: "0x1", negRiskCtfExchange: "0x2", negRiskAdapter: "0x3" },
    },
  } as unknown as Config;
}

function buildHarness(intervalMs: number, hasRestingOrder = true) {
  const bus = new EventEmitter<BotEvents>();
  let botState = makeBotState(hasRestingOrder);
  const store = {
    getState: vi.fn(() => botState),
    setState: (s: BotState) => { botState = s; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

  const getBook = vi.fn((_id: string) => LIVE_BOOK);
  const signOrder = vi.fn(async () => ({ ...STUB_SIGNED_ORDER }));
  // cancelOrders is called by the reconcile path; we don't care about its
  // behaviour here (the reconcile path runs after the periodic timer fires,
  // and a fresh order is placed — we only verify the periodic cancel itself).
  const cancelOrders = vi.fn(async () => ({ cancelled: ["order_resting_periodic"], failed: [] }));
  const postOrders = vi.fn(async () => [{ orderId: "order_new_periodic", status: "live" }]);
  // cancelMarketOrders is the function the periodic timer will call.
  const cancelMarketOrders = vi.fn(async () => ({ cancelled: [], failed: [] }));

  const log = {
    info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
    child: function() { return log; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"];

  const engine = createOrderManagerEngine({
    bus,
    store: store as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"],
    config: buildConfig(intervalMs),
    clobAdapter: {
      postOrders,
      cancelOrders,
      cancelMarketOrders,
      cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
    chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
    getBook,
    log,
  });

  return {
    bus, engine,
    cancelMarketOrders, cancelOrders, postOrders,
    setState: (s: BotState) => { botState = s; },
  };
}

function spreadEvent(): LpSpreadCalculatedEvent {
  return {
    marketId: MARKET_ID,
    bidPrice: 0.50,
    askPrice: 0.51,
    totalSpread: 0.01,
    spreadRatio: 0.1,
    trigger: "drift",
    timestamp: new Date(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe("order-manager-engine: periodic cancel-and-repost", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires targeted cancelOrders after (interval + offset) and emits order:cancelled with reason='periodic'", async () => {
    const intervalMs = 30_000;
    const { bus, engine, cancelOrders } = buildHarness(intervalMs);

    const cancelledEvents: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelledEvents.push(e));

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    // Let the initial reconcile micro-task settle.
    await vi.advanceTimersByTimeAsync(50);

    // Clear: the initial reconcile may have invoked cancelOrders to swap the
    // resting order — we only want to observe periodic-timer invocations.
    cancelOrders.mockClear();
    const periodicsBefore = cancelledEvents.filter((e) => e.reason === "periodic").length;
    expect(periodicsBefore).toBe(0);

    // Advance past one full interval. Offset is at most (intervalSec-1)s =
    // 29_000 ms, so by 2 × intervalMs we've definitely crossed the first fire.
    await vi.advanceTimersByTimeAsync(intervalMs * 2 + 1_000);

    // Periodic fire uses a targeted cancelOrders(buyIds) — SELLs are owned by
    // the unwind engine and must never be hit by the LP's periodic path.
    expect(cancelOrders).toHaveBeenCalled();
    const firstCallArgs = cancelOrders.mock.calls[0] as unknown as Array<unknown>;
    const passedIds = firstCallArgs[0] as ReadonlyArray<string>;
    expect(passedIds).toContain("order_resting_periodic");

    // An order:cancelled event should have been emitted with reason "periodic".
    const periodicCancels = cancelledEvents.filter((e) => e.reason === "periodic");
    expect(periodicCancels.length).toBeGreaterThanOrEqual(1);
    expect(periodicCancels[0]?.orderId).toBe("order_resting_periodic");
    expect(periodicCancels[0]?.marketId).toBe(MARKET_ID);

    await engine.stop();
  });

  it("does NOT schedule a timer when periodicRepost.intervalMs = 0 (feature disabled)", async () => {
    const { bus, engine, cancelMarketOrders } = buildHarness(0);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await vi.advanceTimersByTimeAsync(50);

    // Advance far past any reasonable interval — nothing should fire.
    await vi.advanceTimersByTimeAsync(120_000);

    expect(cancelMarketOrders).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("clears the timer when the market is removed", async () => {
    const intervalMs = 30_000;
    const { bus, engine, cancelMarketOrders, setState } = buildHarness(intervalMs);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await vi.advanceTimersByTimeAsync(50);

    // Remove the market — this clears the timer AND removes it from state so
    // the periodic handler's phase check also protects us.
    setState({
      markets: {},
      marketConfigs: {},
      openPositions: {},
    });
    bus.emit("market:removed", {
      marketId: MARKET_ID,
      reason: "reward_ended",
      timestamp: new Date(),
    });

    // The market:removed handler calls cancelAllForMarket("market_disabled") which
    // uses cancelMarketOrders — but only when there are active orders. With the
    // market wiped from state there are no active orders, so nothing should be
    // called. Reset the mock to count ONLY subsequent periodic fires (if any).
    cancelMarketOrders.mockClear();

    // Advance past several intervals — the periodic timer must not fire.
    await vi.advanceTimersByTimeAsync(intervalMs * 3 + 1_000);

    expect(cancelMarketOrders).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("clears the timer when the market fill-trips", async () => {
    const intervalMs = 30_000;
    const { bus, engine, cancelMarketOrders, setState } = buildHarness(intervalMs);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await vi.advanceTimersByTimeAsync(50);

    // Simulate fill-trip: phase → FILL_TRIPPED + emit market:fill-tripped.
    setState({
      markets: {
        [MARKET_ID]: makeMarketState({ phase: "FILL_TRIPPED", activeOrders: {} }),
      },
      marketConfigs: { [MARKET_ID]: makeMarketConfig() },
      openPositions: {},
    });
    bus.emit("market:fill-tripped", { marketId: MARKET_ID, timestamp: new Date() });

    // Reset mock so we're not counting the fill-trip's own cancelMarketOrders call
    // (it fires once as part of fill-tripped cleanup).
    cancelMarketOrders.mockClear();

    // Advance past several intervals — no further cancelMarketOrders calls.
    await vi.advanceTimersByTimeAsync(intervalMs * 3 + 1_000);

    expect(cancelMarketOrders).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("clears all periodic timers on engine.stop()", async () => {
    const intervalMs = 30_000;
    const { bus, engine, cancelMarketOrders } = buildHarness(intervalMs);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await vi.advanceTimersByTimeAsync(50);

    await engine.stop();
    cancelMarketOrders.mockClear();

    // Advance well past what would be several fires — nothing should fire
    // because stop() should have cleared every pending timer.
    await vi.advanceTimersByTimeAsync(intervalMs * 5);

    expect(cancelMarketOrders).not.toHaveBeenCalled();
  });

  it("schedules each fire independently (chained setTimeout, not setInterval)", async () => {
    // After the first fire, another fire must be scheduled for ~intervalMs later.
    // This verifies the chain-schedule recursion is wired correctly.
    const intervalMs = 30_000;
    const { bus, engine } = buildHarness(intervalMs);

    const periodicEvents: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => {
      if (e.reason === "periodic") periodicEvents.push(e);
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await vi.advanceTimersByTimeAsync(50);

    // First fire: within the first 2 intervals the timer must have fired ≥ 1×.
    await vi.advanceTimersByTimeAsync(intervalMs * 2 + 1_000);
    const firstFireCount = periodicEvents.length;
    expect(firstFireCount).toBeGreaterThanOrEqual(1);

    // Second fire: advance by another full interval — count should grow.
    await vi.advanceTimersByTimeAsync(intervalMs + 1_000);
    expect(periodicEvents.length).toBeGreaterThan(firstFireCount);

    await engine.stop();
  });
});

// ─── SELL-protection tests ────────────────────────────────────────────────
//
// Core invariant for task #39: the unwind engine posts GTC passive SELLs
// while draining a position. Every mid-run cancel path in the LP order
// manager must leave those SELLs untouched — cancelling them would cost
// queue position on an active unwind. The LP owns BUYs only.
//
// We seed state with both a BUY and a SELL in `activeOrders`, fire each
// LP-side cancel trigger, and assert (a) the targeted cancelOrders call
// carries only the BUY id, (b) the market-wide cancelMarketOrders endpoint
// is NEVER invoked, and (c) the order:cancelled event fires only for the
// BUY.

describe("order-manager-engine: SELL (unwind) orders are never cancelled mid-run", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const BUY_ID = "order_lp_buy";
  const SELL_ID = "order_unwind_sell";

  function seedWithBuyAndSell(): BotState {
    const activeOrders: Record<string, ActiveOrder> = {
      [BUY_ID]: {
        orderId: BUY_ID, marketId: MARKET_ID, tokenId: TOKEN_ID,
        side: "BUY", price: 0.50, size: 200, layer: 0, placedAt: new Date(),
      },
      [SELL_ID]: {
        orderId: SELL_ID, marketId: MARKET_ID, tokenId: TOKEN_ID,
        side: "SELL", price: 0.60, size: 100, layer: 0, placedAt: new Date(),
      },
    };
    return {
      markets: { [MARKET_ID]: makeMarketState({ activeOrders }) },
      marketConfigs: { [MARKET_ID]: makeMarketConfig() },
      openPositions: {},
    };
  }

  function buildHarnessWithState(intervalMs: number, initialState: BotState) {
    const bus = new EventEmitter<BotEvents>();
    let botState = initialState;
    const store = {
      getState: vi.fn(() => botState),
      setState: (s: BotState) => { botState = s; },
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

    const getBook = vi.fn((_id: string) => LIVE_BOOK);
    const signOrder = vi.fn(async () => ({ ...STUB_SIGNED_ORDER }));
    const cancelOrders = vi.fn(async (ids: ReadonlyArray<string>) => ({
      cancelled: [...ids], failed: [],
    }));
    const postOrders = vi.fn(async () => [{ orderId: "order_new_buy", status: "live" }]);
    const cancelMarketOrders = vi.fn(async () => ({ cancelled: [], failed: [] }));

    const log = {
      info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
      child: function() { return log; },
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"];

    const engine = createOrderManagerEngine({
      bus,
      store: store as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"],
      config: buildConfig(intervalMs),
      clobAdapter: {
        postOrders, cancelOrders, cancelMarketOrders,
        cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
      } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
      getBook,
      log,
    });

    return { bus, engine, cancelOrders, cancelMarketOrders, postOrders, setState: (s: BotState) => { botState = s; } };
  }

  it("periodic fire cancels only the BUY — SELL (unwind ASK) is left alone", async () => {
    const intervalMs = 30_000;
    const { bus, engine, cancelOrders, cancelMarketOrders } = buildHarnessWithState(intervalMs, seedWithBuyAndSell());

    const cancelled: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelled.push(e));

    await engine.start();
    // We don't emit lp:spread-calculated (which would kick a reconcile-path
    // cancel of the BUY too). Schedule the periodic timer by emitting spread
    // then clear mocks so only the periodic fire is observed.
    bus.emit("lp:spread-calculated", {
      marketId: MARKET_ID, bidPrice: 0.50, askPrice: 0.51,
      totalSpread: 0.01, spreadRatio: 0.1, trigger: "drift", timestamp: new Date(),
    });
    await vi.advanceTimersByTimeAsync(50);

    cancelOrders.mockClear();
    cancelMarketOrders.mockClear();
    cancelled.length = 0;

    // Advance past one full interval plus max offset.
    await vi.advanceTimersByTimeAsync(intervalMs * 2 + 1_000);

    // Market-wide cancel endpoint must NEVER fire — it has no side filter.
    expect(cancelMarketOrders).not.toHaveBeenCalled();

    // Targeted cancelOrders must have been called with the BUY id ONLY.
    const periodicCall = cancelOrders.mock.calls.find((c) => {
      const ids = c[0] as ReadonlyArray<string>;
      return ids.includes(BUY_ID);
    });
    expect(periodicCall).toBeDefined();
    const passedIds = periodicCall?.[0] as ReadonlyArray<string>;
    expect(passedIds).toContain(BUY_ID);
    expect(passedIds).not.toContain(SELL_ID);

    // No order:cancelled event for the unwind SELL.
    const sellCancelledEvents = cancelled.filter((e) => e.orderId === SELL_ID);
    expect(sellCancelledEvents).toHaveLength(0);

    await engine.stop();
  });

  it("market:fill-tripped cancels only the BUY — SELL survives", async () => {
    const { bus, engine, cancelOrders, cancelMarketOrders, setState } = buildHarnessWithState(30_000, seedWithBuyAndSell());

    const cancelled: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelled.push(e));

    await engine.start();

    // Transition phase in state (reducer would normally do this synchronously).
    setState({
      markets: { [MARKET_ID]: makeMarketState({
        phase: "FILL_TRIPPED",
        activeOrders: seedWithBuyAndSell().markets[MARKET_ID]!.activeOrders,
      }) },
      marketConfigs: { [MARKET_ID]: makeMarketConfig() },
      openPositions: {},
    });
    bus.emit("market:fill-tripped", { marketId: MARKET_ID, timestamp: new Date() });

    // Give the void promise chance to run.
    await vi.advanceTimersByTimeAsync(10);

    expect(cancelMarketOrders).not.toHaveBeenCalled();

    // Only one cancelOrders call, carrying only the BUY id.
    const passedIds = (cancelOrders.mock.calls[0]?.[0] ?? []) as ReadonlyArray<string>;
    expect(passedIds).toContain(BUY_ID);
    expect(passedIds).not.toContain(SELL_ID);

    const sellCancelledEvents = cancelled.filter((e) => e.orderId === SELL_ID);
    expect(sellCancelledEvents).toHaveLength(0);

    await engine.stop();
  });

  it("market:removed cancels only the BUY — SELL survives (unwind engine escalates it separately)", async () => {
    const { bus, engine, cancelOrders, cancelMarketOrders } = buildHarnessWithState(30_000, seedWithBuyAndSell());

    const cancelled: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelled.push(e));

    await engine.start();
    bus.emit("market:removed", { marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date() });

    await vi.advanceTimersByTimeAsync(10);

    expect(cancelMarketOrders).not.toHaveBeenCalled();
    const passedIds = (cancelOrders.mock.calls[0]?.[0] ?? []) as ReadonlyArray<string>;
    expect(passedIds).toContain(BUY_ID);
    expect(passedIds).not.toContain(SELL_ID);

    const sellCancelledEvents = cancelled.filter((e) => e.orderId === SELL_ID);
    expect(sellCancelledEvents).toHaveLength(0);

    await engine.stop();
  });

  it("reconcile (lp:spread-calculated → cancel+replace) cancels only the BUY", async () => {
    const { bus, engine, cancelOrders, cancelMarketOrders } = buildHarnessWithState(0 /* no periodic */, seedWithBuyAndSell());

    const cancelled: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelled.push(e));

    await engine.start();
    // Emit a spread with a DIFFERENT bid price so reconcile triggers cancel+place.
    bus.emit("lp:spread-calculated", {
      marketId: MARKET_ID, bidPrice: 0.48, askPrice: 0.51,
      totalSpread: 0.03, spreadRatio: 0.3, trigger: "drift", timestamp: new Date(),
    });
    await vi.advanceTimersByTimeAsync(50);

    expect(cancelMarketOrders).not.toHaveBeenCalled();

    // Reconcile's cancelOrders pass must include the BUY and exclude the SELL.
    const allPassedIds = cancelOrders.mock.calls.flatMap((c) => c[0] as ReadonlyArray<string>);
    expect(allPassedIds).not.toContain(SELL_ID);

    // And the emitted order:cancelled events exclude the SELL.
    const sellCancelledEvents = cancelled.filter((e) => e.orderId === SELL_ID);
    expect(sellCancelledEvents).toHaveLength(0);

    await engine.stop();
  });
});

// ─── Partial-cancel guard tests ───────────────────────────────────────────
//
// Regression coverage for the FIFA orphan-orders incident (db-export
// 2026-05-03): cancelAllLpForMarket asked Polymarket to cancel a pair
// of LP BUYs and Polymarket's response confirmed only one of them.
// The pre-fix behaviour silently dropped the unconfirmed id from
// in-memory state, hiding it from every subsequent cancel/place cycle.
// Across many phase churn cycles + bot restarts the bot accumulated
// orphan orders that survived shutdown and led to duplicate live
// orders at different prices.
//
// Fix: when the CLOB doesn't confirm every id we asked to cancel,
// emit order:cancelled ONLY for the confirmed ids (so still-live
// orders stay tracked and get retried on the next cycle), and log
// at error level so the operator can spot a stuck cancel.

describe("order-manager-engine: cancelAllLpForMarket partial-cancel guard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const YES_BUY_ID = "order_yes_buy_partial";
  const NO_BUY_ID = "order_no_buy_partial";
  const YES_TOKEN = TOKEN_ID;
  const NO_TOKEN = "token_no_periodic";

  function seedWithTwoBuys(): BotState {
    const activeOrders: Record<string, ActiveOrder> = {
      [YES_BUY_ID]: {
        orderId: YES_BUY_ID, marketId: MARKET_ID, tokenId: YES_TOKEN,
        side: "BUY", price: 0.50, size: 200, layer: 0, placedAt: new Date(),
      },
      [NO_BUY_ID]: {
        orderId: NO_BUY_ID, marketId: MARKET_ID, tokenId: NO_TOKEN,
        side: "BUY", price: 0.49, size: 200, layer: 0, placedAt: new Date(),
      },
    };
    return {
      markets: { [MARKET_ID]: makeMarketState({ activeOrders }) },
      marketConfigs: { [MARKET_ID]: makeMarketConfig() },
      openPositions: {},
    };
  }

  function buildHarnessWithLog(
    intervalMs: number,
    initialState: BotState,
    cancelOrdersImpl: (ids: ReadonlyArray<string>) => Promise<{ cancelled: string[]; failed: string[] }>,
  ) {
    const bus = new EventEmitter<BotEvents>();
    let botState = initialState;
    const store = {
      getState: vi.fn(() => botState),
      setState: (s: BotState) => { botState = s; },
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

    const getBook = vi.fn((_id: string) => LIVE_BOOK);
    const signOrder = vi.fn(async () => ({ ...STUB_SIGNED_ORDER }));
    const cancelOrders = vi.fn(cancelOrdersImpl);
    const postOrders = vi.fn(async () => [{ orderId: "new_order", status: "live" }]);
    const cancelMarketOrders = vi.fn(async () => ({ cancelled: [], failed: [] }));

    const log = {
      info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
      child(): typeof log { return log; },
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"] & {
      info: ReturnType<typeof vi.fn>;
      warn: ReturnType<typeof vi.fn>;
      debug: ReturnType<typeof vi.fn>;
      error: ReturnType<typeof vi.fn>;
    };

    const engine = createOrderManagerEngine({
      bus,
      store: store as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"],
      config: buildConfig(intervalMs),
      clobAdapter: {
        postOrders, cancelOrders, cancelMarketOrders,
        cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
      } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
      getBook,
      log,
    });

    return { bus, engine, cancelOrders, log, setState: (s: BotState) => { botState = s; } };
  }

  it("emits order:cancelled ONLY for ids the CLOB confirmed cancelled", async () => {
    // Polymarket confirms YES, drops NO from the response (the production
    // failure mode that orphaned the FIFA orders). We must not emit
    // order:cancelled for NO_BUY_ID — its in-memory tracking has to stay
    // intact so the next cycle retries the cancel.
    const { bus, engine, cancelOrders } = buildHarnessWithLog(
      0,
      seedWithTwoBuys(),
      async (_ids) => ({ cancelled: [YES_BUY_ID], failed: [] }),
    );

    const cancelled: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelled.push(e));

    await engine.start();
    bus.emit("market:removed", {
      marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date(),
    });
    await vi.advanceTimersByTimeAsync(10);

    // Both ids submitted to the CLOB.
    const passedIds = (cancelOrders.mock.calls[0]?.[0] ?? []) as ReadonlyArray<string>;
    expect(passedIds).toContain(YES_BUY_ID);
    expect(passedIds).toContain(NO_BUY_ID);

    // But order:cancelled fires only for the confirmed YES_BUY_ID.
    const cancelledIds = cancelled.map((e) => e.orderId);
    expect(cancelledIds).toContain(YES_BUY_ID);
    expect(cancelledIds).not.toContain(NO_BUY_ID);

    await engine.stop();
  });

  it("logs at error level when the CLOB partial-cancels — operator-visible signal", async () => {
    const { bus, engine, log } = buildHarnessWithLog(
      0,
      seedWithTwoBuys(),
      async (_ids) => ({ cancelled: [YES_BUY_ID], failed: [] }),
    );

    await engine.start();
    bus.emit("market:removed", {
      marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date(),
    });
    await vi.advanceTimersByTimeAsync(10);

    const errorLog = log as unknown as { error: ReturnType<typeof vi.fn> };
    const errorCalls = errorLog.error.mock.calls;
    // Exactly one error log: the partial-cancel surfacing.
    const partialCancelLog = errorCalls.find((c) => {
      const ctx = c[0] as { notCancelled?: ReadonlyArray<string> };
      return Array.isArray(ctx.notCancelled) && ctx.notCancelled.includes(NO_BUY_ID);
    });
    expect(partialCancelLog).toBeDefined();

    await engine.stop();
  });

  it("happy path: full cancel confirmation logs at debug, no error", async () => {
    // Symmetric assertion: when the CLOB confirms BOTH ids, the error path
    // must NOT fire — otherwise the noise would drown out genuine partial
    // failures.
    const { bus, engine, log } = buildHarnessWithLog(
      0,
      seedWithTwoBuys(),
      async (ids) => ({ cancelled: [...ids], failed: [] }),
    );

    await engine.start();
    bus.emit("market:removed", {
      marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date(),
    });
    await vi.advanceTimersByTimeAsync(10);

    const errorLog = log as unknown as { error: ReturnType<typeof vi.fn> };
    const partialCancelErrors = errorLog.error.mock.calls.filter((c) => {
      const ctx = c[0] as { notCancelled?: ReadonlyArray<string> };
      return Array.isArray(ctx.notCancelled);
    });
    expect(partialCancelErrors).toHaveLength(0);

    await engine.stop();
  });

  it("zero-confirmation (CLOB cancelled nothing) keeps every order tracked", async () => {
    // Worst case: CLOB returned an empty cancelled list (e.g. transient
    // upstream error swallowed inside the adapter, or full rate-limit
    // bounce). No order:cancelled events fire; every order stays in
    // in-memory state for the next cycle to retry.
    const { bus, engine } = buildHarnessWithLog(
      0,
      seedWithTwoBuys(),
      async (_ids) => ({ cancelled: [], failed: [] }),
    );

    const cancelled: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelled.push(e));

    await engine.start();
    bus.emit("market:removed", {
      marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date(),
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(cancelled).toHaveLength(0);

    await engine.stop();
  });
});
