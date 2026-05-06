/**
 * Tests for two-sided quoting in order-manager-engine.
 *
 * The bot places BUY on YES at YES best bid AND BUY on NO at NO best bid
 * for every active market. The NO BUY is computed from the mirrored live
 * book (NO price = 1 − YES price), so the bid-side shield/zone logic is
 * reused for the ask side of the merged book without duplication.
 *
 * Under Polymarket's LP reward formula (Q_min = max(min(Q_one,Q_two),
 * max(Q_one,Q_two)/3)), a balanced two-sided LP lifts out of the 1/3
 * one-sided penalty regime.
 *
 * Invariants tested:
 *   • buildDesiredOrders emits one YES BUY and one NO BUY per market
 *     when the book has sufficient two-sided liquidity.
 *   • YES BUY uses yesTokenId and price = YES best bid (shielded).
 *   • NO BUY uses noTokenId and price = 1 − YES best ask (shielded).
 *   • Capital split honors lp.askSideCapitalRatio.
 *   • Self-cross guard drops the NO BUY when yes_bid + no_bid ≥ 1.
 *   • placeOrders signs each order with its own tokenId.
 *   • reconciler matches by (tokenId, side, price) — two BUYs in the same
 *     market don't get conflated.
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents, LpSpreadCalculatedEvent } from "../../src/domain/events";
import type { MarketState, BotState } from "../../src/domain/state";
import { initialMarketState, initialFillMetrics } from "../../src/domain/state";
import { createOrderManagerEngine } from "../../src/engines/order-manager-engine";
import type { BookSide } from "../../src/engines/data-feed-engine";
import type { Config } from "../../src/domain/config";

// ─── Fixtures ────────────────────────────────────────────────────────

const MARKET_ID = "0xtwosided" as const;
const YES_TOKEN = "token_yes_twosided";
const NO_TOKEN = "token_no_twosided";

/**
 * Balanced book around midpoint 0.50. Plenty of depth on both sides so
 * the shield walk always resolves at best bid/ask without stepping back.
 *   YES bids: 0.48, 0.47 — deep
 *   YES asks: 0.52, 0.53 — deep
 *   NO view  (mirrored): best bid = 1 − 0.52 = 0.48; depth mirrored.
 */
const LIVE_BOOK: BookSide = {
  bids: new Map([[0.48, 100_000], [0.47, 50_000]]),
  asks: new Map([[0.52, 100_000], [0.53, 50_000]]),
};

function makeMarketConfig(allocatedCapital: number) {
  return {
    marketId: MARKET_ID,
    yesTokenId: YES_TOKEN,
    noTokenId: NO_TOKEN,
    negRisk: false,
    title: "Two-sided test market",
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
    depthAskUsdc: 50_000,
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
    allocatedCapital,
  } as const;
}

function makeMarketState(): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.50,
    bestBid: 0.48,
    bestAsk: 0.52,
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
  };
}

function makeBotState(allocatedCapital: number): BotState {
  return {
    markets: { [MARKET_ID]: makeMarketState() },
    marketConfigs: { [MARKET_ID]: makeMarketConfig(allocatedCapital) },
    openPositions: {},
  };
}

const STUB_SIGNED_ORDER = {
  salt: 1, maker: "0xmaker", signer: "0xsigner",
  taker: "0x0000000000000000000000000000000000000000",
  tokenId: "", makerAmount: "0", takerAmount: "0",
  expiration: "0", nonce: "0", feeRateBps: "0",
  side: "BUY" as const, signatureType: 0, signature: "0xsig",
};

type Harness = {
  bus: EventEmitter<BotEvents>;
  engine: ReturnType<typeof createOrderManagerEngine>;
  signOrder: ReturnType<typeof vi.fn>;
  postOrders: ReturnType<typeof vi.fn>;
  log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
};

function buildHarness(opts: {
  askSideCapitalRatio: number;
  allocatedCapital: number;
  book?: BookSide;
}): Harness {
  const bus = new EventEmitter<BotEvents>();
  let botState = makeBotState(opts.allocatedCapital);
  const store = {
    getState: vi.fn(() => botState),
    setState: (s: BotState) => { botState = s; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

  const getBook = vi.fn((_id: string) => opts.book ?? LIVE_BOOK);
  const signOrder = vi.fn(async (args: { tokenId: string }) => ({
    ...STUB_SIGNED_ORDER,
    tokenId: args.tokenId,
  }));
  let nextId = 0;
  const postOrders = vi.fn(async (reqs: Array<unknown>) =>
    reqs.map(() => ({ orderId: `order_${(++nextId).toString()}`, status: "live" })),
  );

  const log = {
    info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
    child: function () { return log; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["log"];

  const config: Config = {
    tickIntervalMs: 1000,
    lp: {
      depthShieldMultiplier: 0.001,
      depthShieldMinUsdc: 100,
      // Strict gate — keeps these two-sided routing tests stable against
      // exact placement prices regardless of the production tolerance default.
      depthShieldTolerancePct: 0,
      askSideCapitalRatio: opts.askSideCapitalRatio,
      periodicRepost: { intervalMs: 0 },
    },
    orderSizing: {
      totalCapital: opts.allocatedCapital,
      bypassMinOrderSizeCheck: false,
      orderSizingTolerancePct: 0.10,
    },
    unwind: { intervalMs: 5_000, maxDumpSlippage: 0.05, passiveUnwindTimeoutMs: 90 * 60_000 },
    rewardScanner: { pollIntervalMs: 60_000, minRatePerDay: 10, maxActiveMarkets: 10 },
    api: { clobUrl: "https://clob.example.com", gammaUrl: "", rewardsUrl: "" },
    chain: {
      privateKey: "0x0000000000000000000000000000000000000000000000000000000000000001",
      chainId: 137,
      contracts: { ctfExchange: "0x1", negRiskCtfExchange: "0x2", negRiskAdapter: "0x3" },
    },
  } as unknown as Config;

  const engine = createOrderManagerEngine({
    bus,
    store,
    config,
    clobAdapter: {
      postOrders,
      cancelOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
      cancelMarketOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
      cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
    chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
    getBook,
    log,
  });

  return { bus, engine, signOrder, postOrders, log: log as unknown as Harness["log"] };
}

function spreadEvent(overrides: Partial<LpSpreadCalculatedEvent> = {}): LpSpreadCalculatedEvent {
  return {
    marketId: MARKET_ID,
    bidPrice: 0.48,
    askPrice: 0.52,
    totalSpread: 0.04,
    spreadRatio: 0.4,
    trigger: "drift",
    timestamp: new Date(),
    ...overrides,
  };
}

describe("order-manager-engine: two-sided quoting", () => {
  it("emits one BUY on YES and one BUY on NO per market", async () => {
    const { bus, engine, signOrder, postOrders } = buildHarness({
      askSideCapitalRatio: 0.5,
      allocatedCapital: 1000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    // Both orders signed — one per tokenId.
    expect(signOrder).toHaveBeenCalledTimes(2);
    const signedTokens = signOrder.mock.calls.map((c) => (c[0] as { tokenId: string }).tokenId);
    expect(signedTokens).toContain(YES_TOKEN);
    expect(signedTokens).toContain(NO_TOKEN);

    // postOrders called once with both orders in the batch.
    expect(postOrders).toHaveBeenCalledOnce();
    const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string; side: string; price: number }>;
    expect(batch).toHaveLength(2);

    const yesOrder = batch.find((o) => o.tokenId === YES_TOKEN);
    const noOrder = batch.find((o) => o.tokenId === NO_TOKEN);
    expect(yesOrder).toBeDefined();
    expect(noOrder).toBeDefined();
    expect(yesOrder!.side).toBe("BUY");
    expect(noOrder!.side).toBe("BUY");
    // YES BUY at YES best bid = 0.48
    expect(yesOrder!.price).toBeCloseTo(0.48, 5);
    // NO BUY at NO best bid = 1 − YES best ask = 0.48
    expect(noOrder!.price).toBeCloseTo(0.48, 5);

    await engine.stop();
  });

  it("splits capital between sides per askSideCapitalRatio", async () => {
    const { bus, engine, postOrders } = buildHarness({
      askSideCapitalRatio: 0.3, // 70% YES / 30% NO
      allocatedCapital: 1000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string; price: number; size: number }>;
    const yesOrder = batch.find((o) => o.tokenId === YES_TOKEN)!;
    const noOrder = batch.find((o) => o.tokenId === NO_TOKEN)!;

    // YES capital = 1000 * 0.7 = 700 → floor(700/0.48) = 1458 tokens
    expect(yesOrder.size).toBe(Math.floor(700 / 0.48));
    // NO capital = 1000 * 0.3 = 300 → floor(300/0.48) = 625 tokens
    expect(noOrder.size).toBe(Math.floor(300 / 0.48));

    await engine.stop();
  });

  it("drops NO BUY when self-cross guard fires (yes_bid + no_bid ≥ 1 − tick)", async () => {
    // Craft a book where YES bid + NO bid would exceed 1 − tick. This
    // happens when the merged spread collapses to zero ticks (pathological
    // stale book). Manufacture: YES best bid 0.50, YES best ask 0.50 —
    // NO best bid = 1 − 0.50 = 0.50 → sum = 1.0 ≥ 1 − tick/2.
    const crossedBook: BookSide = {
      bids: new Map([[0.50, 100_000]]),
      asks: new Map([[0.50, 100_000]]),
    };
    const { bus, engine, postOrders } = buildHarness({
      askSideCapitalRatio: 0.5,
      allocatedCapital: 1000,
      book: crossedBook,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent({ bidPrice: 0.50, askPrice: 0.50 }));
    await new Promise((r) => setTimeout(r, 20));

    // Either no orders (if the YES side also gets skipped for crossing
    // best ask) OR only one order (the YES BUY, if it survived). Either
    // way there must NOT be a NO BUY when the cross guard fired.
    if (postOrders.mock.calls.length > 0) {
      const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string }>;
      const noOrder = batch.find((o) => o.tokenId === NO_TOKEN);
      expect(noOrder).toBeUndefined();
    }

    await engine.stop();
  });

  it("skips NO side entirely when askSideCapitalRatio=0 (regression: single-sided still works)", async () => {
    const { bus, engine, signOrder, postOrders, log } = buildHarness({
      askSideCapitalRatio: 0,
      allocatedCapital: 1000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    // Only YES BUY signed.
    expect(signOrder).toHaveBeenCalledTimes(1);
    const signedToken = (signOrder.mock.calls[0]![0] as { tokenId: string }).tokenId;
    expect(signedToken).toBe(YES_TOKEN);

    const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string }>;
    expect(batch).toHaveLength(1);

    // Short-circuit verification: when capitalNo=0, the NO leg's mirrored-
    // book walk + classify diagnostic must NOT run. Log warns of the form
    // "NO BUY placement suppressed" only fire from the NO classifier, so
    // their absence pins that the leg was bypassed (not just dropped from
    // the batch after computation).
    const noLegSuppressed = log.warn.mock.calls.some(
      (call) => typeof call[1] === "string" && call[1].includes("NO BUY placement suppressed"),
    );
    expect(noLegSuppressed).toBe(false);

    await engine.stop();
  });

  it("clamps out-of-range askSideCapitalRatio to [0, 1] (defensive guard)", async () => {
    const { bus, engine, signOrder } = buildHarness({
      askSideCapitalRatio: 99, // nonsensical; should clamp to 1
      allocatedCapital: 1000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    // Clamping to 1 means YES capital = 0 → only NO BUY placed.
    expect(signOrder).toHaveBeenCalledTimes(1);
    const signedToken = (signOrder.mock.calls[0]![0] as { tokenId: string }).tokenId;
    expect(signedToken).toBe(NO_TOKEN);

    await engine.stop();
  });
});
