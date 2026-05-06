/**
 * Regression tests for the cross-spread BUY guard in order-manager-engine.
 *
 * Root cause (Varillas/Mena incident):
 *   buildDesiredOrders computed the cross-spread guard using `market.bestAsk`
 *   from state, which was stale at 0.61 even though the live book had asks at
 *   0.59. The guard `bidPrice(0.59) >= bestAsk(0.61)` evaluated false, so a
 *   BUY at 0.59 was placed. The exchange matched it immediately as a taker.
 *
 * Fix: the guard now uses `liveBestAsk = Math.min(...book.asks.keys())` which
 * always reflects the current WS book regardless of state lag.
 *
 * These tests inject a stale market state (bestAsk=0.61) but a live book with
 * asks at 0.59, then fire an lp:spread-calculated event with bidPrice=0.59.
 * The engine must NOT call clobAdapter.postOrders with a BUY order.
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

// ─── Fixtures ────────────────────────────────────────────────────────────

const MARKET_ID = "0xdeadbeef" as const;
const TOKEN_ID = "token_yes_111";

/** Minimal valid LpMarketConfig (binary market). */
const MARKET_CONFIG = {
  marketId: MARKET_ID,
  yesTokenId: TOKEN_ID,
  noTokenId: "token_no_222",
  negRisk: false,
  title: "Test market",
  tickSize: 0.01,
  minOrderSize: 5,
  clobMinOrderSize: 5,
  rewardsMaxSpread: 0.05,
  ratePerDay: 100,
  competitiveness: 1.0,
  rewardScore: 100,
  maxPosition: 10_000,
  eventStartTime: null,
  eventSlug: null,
  outcomeYes: null,
  outcomeNo: null,
  volume24h: 10_000,
  bidVol24h: 5_000,
  askVol24h: 5_000,
  depthBidUsdc: 5_000,
  depthAskUsdc: 5_000,
  queueAheadUsdc: 0,
  noQueueAheadUsdc: 0,
  fillRisk: 0.1,
  shieldUsdc: 1_000,
  shieldUsdcNo: 1_000,
  marketShareFactor: 1,
  expectedDailyReward: 100,
  expectedFillsPerDay: 2.4,
  dumpCostPerDay: 0,
  feeCostPerDay: 0,
  compositeScore: 100,
  makerFeeRate: 0,
  allocatedCapital: 1000,
} as const;

/** Minimal Config wired for tests. */
const CONFIG: Config = {
  tickIntervalMs: 1000,
  lp: {
    depthShieldMultiplier: 0.1,
    depthShieldMinUsdc: 100,
    // Strict gate (no relaxation) — these tests assert exact placement
    // prices against the strict shield. Tolerance is exercised separately
    // in tests/pure/depth-shield.test.ts.
    depthShieldTolerancePct: 0,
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
    totalCapital: 1000,
    bypassMinOrderSizeCheck: false,
  },
  rewardScanner: {
    pollIntervalMs: 60_000,
    minRatePerDay: 10,
    maxActiveMarkets: 10,
  },
  risk: {
    maxNetExposure: 500,
    maxGrossExposure: 1000,
  },
  api: {
    clobUrl: "https://clob.example.com",
    gammaUrl: "https://gamma.example.com",
    rewardsUrl: "https://rewards.example.com",
  },
  chain: {
    privateKey: "0x0000000000000000000000000000000000000000000000000000000000000001",
    chainId: 137,
    contracts: {
      ctfExchange: "0x1",
      negRiskCtfExchange: "0x2",
      negRiskAdapter: "0x3",
    },
  },
} as unknown as Config;

function makeMarketState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.60,
    bestBid: 0.59,
    bestAsk: 0.61,   // ← STALE value — live book will show 0.59
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
    ...overrides,
  };
}

function makeBotState(marketState: MarketState): BotState {
  return {
    markets: { [MARKET_ID]: marketState },
    marketConfigs: { [MARKET_ID]: MARKET_CONFIG },
    openPositions: {},
  };
}

/** Minimal signed order stub. */
const STUB_SIGNED_ORDER = {
  salt: 1,
  maker: "0xmaker",
  signer: "0xsigner",
  taker: "0x0000000000000000000000000000000000000000",
  tokenId: TOKEN_ID,
  makerAmount: "59",
  takerAmount: "100",
  expiration: "0",
  nonce: "0",
  feeRateBps: "0",
  side: "BUY" as const,
  signatureType: 0,
  signature: "0xsig",
};

// ─── Test harness ─────────────────────────────────────────────────────────

function buildHarness(
  marketState: MarketState,
  liveBook: BookSide,
) {
  const bus = new EventEmitter<BotEvents>();

  let botState = makeBotState(marketState);
  const store = {
    getState: vi.fn(() => botState),
    // Allow tests to update state mid-test
    setState: (s: BotState) => { botState = s; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"] & {
    setState: (s: BotState) => void;
  };

  const getBook = vi.fn((_id: string) => liveBook);

  const signOrder = vi.fn(async () => ({ ...STUB_SIGNED_ORDER }));
  const chainAdapter = { signOrder };

  const postOrders = vi.fn(async () => []);
  const cancelOrders = vi.fn(async () => ({ cancelled: [], failed: [] }));
  const clobAdapter = {
    postOrders,
    cancelOrders,
    cancelMarketOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
    cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
  };

  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => log,
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"];

  const engine = createOrderManagerEngine({
    bus,
    store: store as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"],
    config: CONFIG,
    clobAdapter: clobAdapter as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
    chainAdapter: chainAdapter as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
    getBook,
    log,
  });

  return { bus, engine, store, getBook, signOrder, postOrders, cancelOrders };
}

function spreadEvent(bidPrice: number, askPrice: number): LpSpreadCalculatedEvent {
  return {
    marketId: MARKET_ID,
    bidPrice,
    askPrice,
    totalSpread: askPrice - bidPrice,
    spreadRatio: (askPrice - bidPrice) / 2 / 0.05,
    trigger: "drift",
    timestamp: new Date(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe("order-manager-engine: cross-spread BUY guard uses live book (regression)", () => {
  it("skips BUY when live book bestAsk ≤ bidPrice even if state.bestAsk is higher (stale)", async () => {
    // State says bestAsk = 0.61 (stale). Live book has sell at 0.59.
    // Spread engine emits bidPrice = 0.59.
    // 0.59 >= liveBestAsk(0.59) → should NOT place BUY.
    //
    // IMPORTANT: to trigger the cross-spread guard, the shield walk must first
    // SATISFY at the requested bidPrice (0.59). That requires bids to exist at
    // 0.59 in the live book. If no bids exist there, the walk steps back to 0.58,
    // which is safely below the ask and would (correctly) be placed. This test
    // mirrors the real incident: the exchange had orders queued at 0.59 on both
    // sides, the shield was satisfied at 0.59, and the guard had to catch it.
    const liveBook: BookSide = {
      bids: new Map([
        [0.59, 50_000],  // ← large external depth at 0.59 satisfies shield
        [0.58, 30_000],
      ]),
      asks: new Map([[0.59, 500], [0.60, 800]]),   // ← tightest ask at 0.59
    };
    const marketState = makeMarketState({
      bestAsk: 0.61,  // stale
      bestBid: 0.59,
    });

    const { bus, engine, postOrders } = buildHarness(marketState, liveBook);
    await engine.start();

    bus.emit("lp:spread-calculated", spreadEvent(0.59, 0.61));

    // Allow any micro-tasks to flush
    await new Promise((r) => setTimeout(r, 0));

    // signOrder and postOrders should NOT have been called for a BUY
    const buyCalls = (postOrders.mock.calls as unknown[][]).filter((call) => {
      const reqs = call[0] as Array<{ side: string }>;
      return Array.isArray(reqs) && reqs.some((r) => r.side === "BUY");
    });
    expect(buyCalls).toHaveLength(0);

    await engine.stop();
  });

  it("places BUY when live book bestAsk is above bidPrice (no cross-spread risk)", async () => {
    // Live book ask at 0.61. Spread engine emits bidPrice = 0.59.
    // 0.59 < liveBestAsk(0.61) → safe to place BUY.
    // Inject enough depth at bid side to satisfy the shield.
    const liveBook: BookSide = {
      bids: new Map([
        [0.59, 50_000],   // 50k tokens @ 0.59 = $29,500 ahead of us
        [0.58, 30_000],
      ]),
      asks: new Map([[0.61, 500], [0.62, 800]]),  // ← ask at 0.61
    };
    const marketState = makeMarketState({
      bestAsk: 0.61,  // accurate this time
      bestBid: 0.59,
    });

    const { bus, engine, signOrder, postOrders } = buildHarness(marketState, liveBook);

    // Return a valid response so the order appears placed
    (postOrders as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { orderId: "order_buy_001", status: "live" },
    ]);

    await engine.start();

    bus.emit("lp:spread-calculated", spreadEvent(0.59, 0.61));

    await new Promise((r) => setTimeout(r, 20));

    // signOrder should have been called for a BUY
    const buySignCalls = (signOrder.mock.calls as Array<Array<{ side: string }>>).filter(
      (call) => call[0]?.side === "BUY",
    );
    expect(buySignCalls.length).toBeGreaterThanOrEqual(1);

    await engine.stop();
  });

  it("skips ALL placement when live book is unavailable (no state fallback)", async () => {
    // Fresh subscription / reconnect window: the spread engine may have fired
    // before the first book snapshot arrived. We must NEVER fall back to state
    // values here — stale state is exactly what caused the Varillas/Mena fill.
    const emptyBook: BookSide = {
      bids: new Map(),
      asks: new Map(),
    };
    const marketState = makeMarketState({
      bestAsk: 0.61,   // state has plausible-looking values
      bestBid: 0.59,
    });

    const { bus, engine, postOrders, signOrder } = buildHarness(marketState, emptyBook);
    await engine.start();

    bus.emit("lp:spread-calculated", spreadEvent(0.59, 0.61));
    await new Promise((r) => setTimeout(r, 0));

    // Neither BUY nor SELL should have been placed or signed
    expect(postOrders).not.toHaveBeenCalled();
    expect(signOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("skips BUY when live book bestAsk equals bidPrice (boundary — exact cross)", async () => {
    // bidPrice = 0.60, liveBestAsk = 0.60 → would be taker-filled immediately.
    // Bids at 0.60 satisfy the shield, guard must trip at the boundary.
    const liveBook: BookSide = {
      bids: new Map([
        [0.60, 50_000],  // large depth at 0.60 — shield satisfied here
        [0.59, 30_000],
      ]),
      asks: new Map([[0.60, 200]]),  // ← exact boundary
    };
    const marketState = makeMarketState({
      bestAsk: 0.65,  // stale (would have allowed it without the fix)
      bestBid: 0.59,
    });

    const { bus, engine, postOrders } = buildHarness(marketState, liveBook);
    await engine.start();

    bus.emit("lp:spread-calculated", spreadEvent(0.60, 0.61));

    await new Promise((r) => setTimeout(r, 0));

    const buyCalls = (postOrders.mock.calls as unknown[][]).filter((call) => {
      const reqs = call[0] as Array<{ side: string }>;
      return Array.isArray(reqs) && reqs.some((r) => r.side === "BUY");
    });
    expect(buyCalls).toHaveLength(0);

    await engine.stop();
  });
});

describe("order-manager-engine: runtime shield uses bidVol24h (regression)", () => {
  /**
   * Regression: the runtime depth-shield in order-manager used `volume24h`
   * (two-sided, ~2× actual) instead of `bidVol24h` (bid-consuming only).
   * Markets that passed scanner admission (based on bidVol24h) then failed
   * the runtime shield every tick → 0 orders placed → "picked up but no orders".
   *
   * Blues vs. Utah (0xd30b849998) was the poster child: bidVol24h ≈ 6k → scanner
   * admits, volume24h ≈ 12k → runtime shield = 12k ≈ 2× too high → always fails.
   *
   * Fix: order-manager now reads `marketCfg.bidVol24h` for the shield computation.
   *
   * This test injects a market where:
   *   bidVol24h = 2000 → shield = max(2000 × 0.1, 100) = 200 USDC
   *   volume24h = 8000 → OLD shield = max(8000 × 0.1, 100) = 800 USDC
   *
   * Bid depth = 500 USDC (enough for 200, not for 800). With the fix, BUY
   * should be placed. Under the old code it would be skipped.
   */
  it("places BUY using bidVol24h shield (not inflated volume24h)", async () => {
    const cfg = {
      ...MARKET_CONFIG,
      bidVol24h: 2_000,   // shield = max(2000 × 0.1, 100) = 200
      volume24h: 8_000,   // OLD bug: shield = max(8000 × 0.1, 100) = 800
    };

    // Bid depth: 500 tokens @ 0.50 = $250 USDC ahead. Enough for 200, not 800.
    const liveBook: BookSide = {
      bids: new Map([
        [0.50, 500],
        [0.49, 300],
      ]),
      asks: new Map([[0.55, 200], [0.56, 300]]),
    };

    const marketState = makeMarketState({
      bestBid: 0.50,
      bestAsk: 0.55,
      midpoint: 0.525,
    });

    const bus = new EventEmitter<BotEvents>();
    let botState: BotState = {
      markets: { [MARKET_ID]: marketState },
      marketConfigs: { [MARKET_ID]: cfg as typeof MARKET_CONFIG },
      openPositions: {},
    };

    const store = {
      getState: vi.fn(() => botState),
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

    const getBook = vi.fn((_id: string) => liveBook);
    const signOrder = vi.fn(async () => ({ ...STUB_SIGNED_ORDER }));
    const postOrders = vi.fn(async () => [{ orderId: "order_buy_shield", status: "live" }]);
    const cancelOrders = vi.fn(async () => ({ cancelled: [], failed: [] }));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      child: () => log,
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"];

    const engine = createOrderManagerEngine({
      bus,
      store,
      config: CONFIG,
      clobAdapter: {
        postOrders,
        cancelOrders,
        cancelMarketOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
        cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
      } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
      getBook,
      log,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent(0.49, 0.55));
    await new Promise((r) => setTimeout(r, 20));

    // BUY should have been signed and posted — shield threshold 200 is met by $250 depth
    const buySignCalls = (signOrder.mock.calls as Array<Array<{ side: string }>>).filter(
      (call) => call[0]?.side === "BUY",
    );
    expect(buySignCalls.length).toBeGreaterThanOrEqual(1);

    // The warn log for "BUY depth shield unsatisfied" should NOT have fired
    const shieldWarns = (log.warn as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => typeof call[1] === "string" && call[1].includes("depth shield unsatisfied"),
    );
    expect(shieldWarns).toHaveLength(0);

    await engine.stop();
  });
});
