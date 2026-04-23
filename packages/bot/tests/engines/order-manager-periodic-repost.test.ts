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
import { initialMarketState, initialCircuitBreakerState, initialFillMetrics } from "../../src/domain/state";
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
    volume24h: 10_000,
    bidVol24h: 0,
    depthBidUsdc: 50_000,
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
    circuitBreaker: initialCircuitBreakerState(),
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
      maxDumpSlippage: 0.05,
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

  it("fires cancelMarketOrders after (interval + offset) and emits order:cancelled with reason='periodic'", async () => {
    const intervalMs = 30_000;
    const { bus, engine, cancelMarketOrders } = buildHarness(intervalMs);

    const cancelledEvents: OrderCancelledEvent[] = [];
    bus.on("order:cancelled", (e) => cancelledEvents.push(e));

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    // Let the initial reconcile micro-task settle.
    await vi.advanceTimersByTimeAsync(50);

    // Periodic timer has NOT fired yet — we're well below one full interval.
    expect(cancelMarketOrders).not.toHaveBeenCalled();

    // Advance past one full interval. The offset is at most (intervalSec-1)s =
    // 29_000 ms, so by 2 × intervalMs we've definitely crossed the first fire.
    await vi.advanceTimersByTimeAsync(intervalMs * 2 + 1_000);

    // The timer should have fired at least once, calling cancelMarketOrders.
    expect(cancelMarketOrders).toHaveBeenCalled();
    // Cast: cancelMarketOrders' stub signature is () => …, but the real adapter
    // takes (marketId, tokenId). Re-type the recorded calls so we can assert
    // on the arguments the engine actually passed.
    const calls = cancelMarketOrders.mock.calls as unknown as Array<[string, string]>;
    const firstCall = calls[0];
    expect(firstCall?.[0]).toBe(MARKET_ID);
    expect(firstCall?.[1]).toBe(TOKEN_ID);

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
    const { bus, engine, cancelMarketOrders } = buildHarness(intervalMs);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await vi.advanceTimersByTimeAsync(50);

    // First fire: within the first 2 intervals the timer must have fired ≥ 1×.
    await vi.advanceTimersByTimeAsync(intervalMs * 2 + 1_000);
    const firstFireCount = cancelMarketOrders.mock.calls.length;
    expect(firstFireCount).toBeGreaterThanOrEqual(1);

    // Second fire: advance by another full interval — count should grow.
    await vi.advanceTimersByTimeAsync(intervalMs + 1_000);
    expect(cancelMarketOrders.mock.calls.length).toBeGreaterThan(firstFireCount);

    await engine.stop();
  });
});
