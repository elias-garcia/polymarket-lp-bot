/**
 * Tests for the orderSizingTolerancePct feature in order-manager-engine.
 *
 * Root cause addressed:
 *   Every scanner run updates `allocatedCapital` via MARKETS_REFRESHED. When the
 *   active-set size changes by ±1 market the capital-per-market swings by ~7%
 *   (e.g. 25000/14 = 1786 ↔ 25000/15 = 1667). Without tolerance the reconciler
 *   sees a size mismatch on the very next tick and fires a cancel+replace for
 *   every active market ("stale" reason = size-only change).
 *
 * Fix: restingOrdersMatch accepts a sizeTolerance fraction. If the resting size
 * is within ±tolerance of the desired size the order is considered "unchanged"
 * and no round-trip occurs.
 *
 * Tests:
 *   1. Within tolerance  → no cancel, no re-place.
 *   2. Exceeds tolerance → cancel + re-place.
 *   3. Exact match       → no cancel (baseline sanity).
 *   4. tolerance = 0     → exact equality required; small diff triggers cancel.
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents, LpSpreadCalculatedEvent } from "../../src/domain/events";
import type { MarketState } from "../../src/domain/state";
import { initialMarketState, initialFillMetrics } from "../../src/domain/state";
import type { BotState } from "../../src/domain/state";
import { createOrderManagerEngine } from "../../src/engines/order-manager-engine";
import type { BookSide } from "../../src/engines/data-feed-engine";
import type { Config } from "../../src/domain/config";
import type { ActiveOrder } from "../../src/domain/order";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const MARKET_ID = "0xtolerancetest" as const;
const TOKEN_ID = "token_yes_tol";

/**
 * Live book: large depth at 0.70 so the shield walk always resolves to
 * bidPrice = 0.70 (no stepping back). Asks at 0.71 keep us clear of spread
 * crossing.
 */
const LIVE_BOOK: BookSide = {
  bids: new Map([
    [0.70, 100_000], // plenty of depth — shield always satisfied at 0.70
    [0.69, 50_000],
  ]),
  asks: new Map([[0.71, 5_000], [0.72, 5_000]]),
};

/**
 * Build a market config with the given allocatedCapital.
 * bidVol24h = 0 → shield threshold from depthShieldMinUsdc only (100 USDC).
 * depthShieldMultiplier = 0.01 → shield = max(0, 0.01) = negligible vs 100k.
 */
function makeMarketConfig(allocatedCapital: number) {
  return {
    marketId: MARKET_ID,
    yesTokenId: TOKEN_ID,
    noTokenId: "token_no_tol",
    negRisk: false,
    title: "Tolerance test market",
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
    bidVol24h: 0,      // shield = depthShieldMinUsdc (100) only
    askVol24h: 0,      // ask shield = depthShieldMinUsdc (100) only
    noQueueAheadUsdc: 0,
    shieldUsdcNo: 100,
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
    allocatedCapital,
  } as const;
}

function makeMarketState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.705,
    bestBid: 0.70,
    bestAsk: 0.71,
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
    ...overrides,
  };
}

/** A pre-existing resting BUY order at price=0.70 with a given size. */
function makeRestingOrder(size: number): Record<string, ActiveOrder> {
  return {
    "order_resting_001": {
      orderId: "order_resting_001" as ActiveOrder["orderId"],
      marketId: MARKET_ID as ActiveOrder["marketId"],
      tokenId: TOKEN_ID as ActiveOrder["tokenId"],
      side: "BUY",
      price: 0.70,
      size,
      layer: 0,
      placedAt: new Date(),
    },
  };
}

function makeBotState(allocatedCapital: number, restingSize: number): BotState {
  return {
    markets: {
      [MARKET_ID]: makeMarketState({ activeOrders: makeRestingOrder(restingSize) }),
    },
    marketConfigs: { [MARKET_ID]: makeMarketConfig(allocatedCapital) },
    openPositions: {},
  };
}

const STUB_SIGNED_ORDER = {
  salt: 1, maker: "0xmaker", signer: "0xsigner",
  taker: "0x0000000000000000000000000000000000000000",
  tokenId: TOKEN_ID, makerAmount: "70", takerAmount: "100",
  expiration: "0", nonce: "0", feeRateBps: "0",
  side: "BUY" as const, signatureType: 0, signature: "0xsig",
};

function buildHarness(tolerancePct: number, allocatedCapital: number, restingSize: number) {
  const bus = new EventEmitter<BotEvents>();
  let botState = makeBotState(allocatedCapital, restingSize);
  const store = {
    getState: vi.fn(() => botState),
    setState: (s: BotState) => { botState = s; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

  const getBook = vi.fn((_id: string) => LIVE_BOOK);
  const signOrder = vi.fn(async () => ({ ...STUB_SIGNED_ORDER }));
  const cancelOrders = vi.fn(async () => ({ cancelled: ["order_resting_001"], failed: [] }));
  const postOrders = vi.fn(async () => [{ orderId: "order_new_001", status: "live" }]);

  const log = {
    info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
    child: function() { return log; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"];

  const config: Config = {
    tickIntervalMs: 1000,
    lp: {
      depthShieldMultiplier: 0.001, // tiny multiplier so bidVol24h=0 doesn't block
      depthShieldMinUsdc: 100,
      // Strict gate — orderSizing tolerance tests don't exercise the
      // shield-tolerance path; pinning to 0 keeps existing assertions stable.
      depthShieldTolerancePct: 0,
      // Disable NO-side for this test suite — these tests exercise
      // single-order tolerance matching and only mount a YES-side resting
      // order in the state fixture. With askSideCapitalRatio > 0 the
      // reconciler would see a missing NO BUY and trigger cancel+replace.
      askSideCapitalRatio: 0,
      dumpMinFillRatio: 0.5,
      dumpFakTimeout: 5000,
      minAcceptablePrice: 0.05,
      maxDumpAttempts: 3,
      dailyLossLimitUsdc: 500,
      hardDailyLossLimitUsdc: 1000,
      circuitCooldownMs: 60_000,
      circuitHardCooldownMs: 300_000,
      circuitMaxFillsPerWindow: 5,
      circuitFillWindowMs: 60_000,
    },
    orderSizing: {
      totalCapital: allocatedCapital,
      bypassMinOrderSizeCheck: true, // skip min-size check to isolate tolerance logic
      orderSizingTolerancePct: tolerancePct,
    },
    rewardScanner: { pollIntervalMs: 60_000, minRatePerDay: 10, maxActiveMarkets: 10 },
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

  const engine = createOrderManagerEngine({
    bus,
    store: store as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"],
    config,
    clobAdapter: { postOrders, cancelOrders,
      cancelMarketOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
      cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
    chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
    getBook,
    log,
  });

  return { bus, engine, cancelOrders, postOrders, signOrder };
}

function spreadEvent(): LpSpreadCalculatedEvent {
  return {
    marketId: MARKET_ID,
    bidPrice: 0.70,
    askPrice: 0.71,
    totalSpread: 0.01,
    spreadRatio: 0.1,
    trigger: "drift",
    timestamp: new Date(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("order-manager-engine: orderSizingTolerancePct", () => {
  /**
   * Desired size at allocatedCapital=1786: floor(1786 / 0.70) = 2551
   * Resting size: 2381 (= floor(1667 / 0.70), from previous scan)
   * Difference: |2551 - 2381| / 2551 ≈ 6.7%
   * With 10% tolerance: 6.7% < 10% → should NOT cancel+replace.
   */
  it("skips cancel+replace when size difference is within tolerance (7% swing, 10% tol)", async () => {
    const desiredCapital = 1786;
    const restingSize = 2381; // floor(1667 / 0.70) — from prior scan with more markets
    const { bus, engine, cancelOrders } = buildHarness(0.10, desiredCapital, restingSize);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    expect(cancelOrders).not.toHaveBeenCalled();

    await engine.stop();
  });

  /**
   * Desired size at allocatedCapital=1786: floor(1786 / 0.70) = 2551
   * Resting size: 1785 — more than 10% below desired (|2551-1785|/2551 ≈ 30%)
   * With 10% tolerance: 30% > 10% → should cancel+replace.
   */
  it("cancels and replaces when size difference exceeds tolerance (30% swing, 10% tol)", async () => {
    const desiredCapital = 1786;
    const restingSize = 1785; // far from desired — 30% below
    const { bus, engine, cancelOrders } = buildHarness(0.10, desiredCapital, restingSize);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    expect(cancelOrders).toHaveBeenCalledOnce();

    await engine.stop();
  });

  /**
   * Sanity: exact size match → never cancels regardless of tolerance.
   */
  it("never cancels when resting size exactly matches desired (tolerance = 10%)", async () => {
    const capital = 1786;
    const exactSize = Math.floor(capital / 0.70); // 2551
    const { bus, engine, cancelOrders } = buildHarness(0.10, capital, exactSize);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    expect(cancelOrders).not.toHaveBeenCalled();

    await engine.stop();
  });

  /**
   * When tolerance = 0, even a 1-token difference triggers cancel+replace
   * (original strict-equality behaviour is preserved).
   */
  it("cancels on any size difference when tolerance = 0 (strict mode)", async () => {
    const capital = 1786;
    const desiredSize = Math.floor(capital / 0.70); // 2551
    const restingSize = desiredSize - 1;            // 2550 — 1 token off
    const { bus, engine, cancelOrders } = buildHarness(0, capital, restingSize);

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    expect(cancelOrders).toHaveBeenCalledOnce();

    await engine.stop();
  });
});
