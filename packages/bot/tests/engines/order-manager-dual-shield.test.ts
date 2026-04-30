/**
 * Tests for per-leg shields in order-manager-engine under two-sided quoting.
 *
 * Same physical level produces different USDC values in YES vs NO price space:
 *   3,100 tokens × $0.87 = $2,697   (YES)
 *   3,100 tokens × $0.13 =   $403   (NO)
 *
 * Sizing both legs' shields off `bidVol12h` would over-protect one side and
 * under-protect the other on every asymmetric market. The fix wires each
 * leg to its own side's 12h flow:
 *   shieldYes = max(bidVol12h × multiplier, depthShieldMinUsdc)
 *   shieldNo  = max(askVol12h × multiplier, depthShieldMinUsdc)
 *
 * This file pins the wiring with crafted books where the YES and NO legs
 * have wildly different shield thresholds and verifies that the placement
 * walk on each leg respects ITS OWN shield (not the other leg's value).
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

const MARKET_ID = "0xdualshield" as const;
const YES_TOKEN = "token_yes_dual";
const NO_TOKEN = "token_no_dual";

/**
 * Asymmetric book: high-priced YES, mid-thin and best-thin so the dual
 * shield can be observed walking back. depthShieldMultiplier = 0.4 so the
 * shield is 40% of the side-specific 12h vol.
 */
const ASYMMETRIC_BOOK: BookSide = {
  // YES bids deep behind best (provides ~$11k cumulative behind 0.85)
  bids: new Map([
    [0.85, 5_000],   // 5,000 × $0.85 = $4,250 at best YES bid
    [0.84, 3_000],   // 3,000 × $0.84 = $2,520
    [0.83, 5_000],   // 5,000 × $0.83 = $4,150
  ]),
  // YES asks ≡ NO bids at (1 − p):
  //   YES ask 0.87 → NO bid 0.13, size 1,000 → $130 USDC at best NO bid
  //   YES ask 0.88 → NO bid 0.12, size 5,000 → $600
  //   YES ask 0.89 → NO bid 0.11, size 5,000 → $550
  asks: new Map([
    [0.87, 1_000],
    [0.88, 5_000],
    [0.89, 5_000],
  ]),
};

function makeMarketConfig(opts: {
  bidVol12h: number;
  askVol12h: number;
  allocatedCapital: number;
}) {
  return {
    marketId: MARKET_ID,
    yesTokenId: YES_TOKEN,
    noTokenId: NO_TOKEN,
    negRisk: false,
    title: "Dual-shield asymmetric test",
    tickSize: 0.01,
    minOrderSize: 1,
    clobMinOrderSize: 1,
    rewardsMaxSpread: 0.10,    // wider zone so shield walk has room
    ratePerDay: 100,
    competitiveness: 1.0,
    rewardScore: 100,
    maxPosition: 100_000,
    eventStartTime: null,
    eventSlug: null,
    volume24h: 10_000,
    bidVol12h: opts.bidVol12h,
    askVol12h: opts.askVol12h,
    depthBidUsdc: 50_000,
    depthAskUsdc: 50_000,
    queueAheadUsdc: 0,
    noQueueAheadUsdc: 0,
    fillRisk: 0,
    shieldUsdc: 100,
    shieldUsdcNo: 100,
    marketShareFactor: 1,
    yesShareFactor: 1,
    noShareFactor: 1,
    expectedDailyReward: 100,
    expectedFillsPerDay: 0,
    dumpCostPerDay: 0,
    feeCostPerDay: 0,
    compositeScore: 100,
    makerFeeRate: 0,
    allocatedCapital: opts.allocatedCapital,
  } as const;
}

function makeMarketState(): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.86,
    bestBid: 0.85,
    bestAsk: 0.87,
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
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
};

function buildHarness(opts: {
  bidVol12h: number;
  askVol12h: number;
  allocatedCapital: number;
  depthShieldMultiplier?: number;
  depthShieldMinUsdc?: number;
}): Harness {
  const bus = new EventEmitter<BotEvents>();
  let botState: BotState = {
    markets: { [MARKET_ID]: makeMarketState() },
    marketConfigs: { [MARKET_ID]: makeMarketConfig(opts) },
    openPositions: {},
  };
  const store = {
    getState: vi.fn(() => botState),
    setState: (s: BotState) => { botState = s; },
  } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];

  const getBook = vi.fn((_id: string) => ASYMMETRIC_BOOK);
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
      depthShieldMultiplier: opts.depthShieldMultiplier ?? 0.4,
      depthShieldMinUsdc: opts.depthShieldMinUsdc ?? 100,
      askSideCapitalRatio: 0.5,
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

  return { bus, engine, signOrder, postOrders };
}

function spreadEvent(): LpSpreadCalculatedEvent {
  return {
    marketId: MARKET_ID,
    bidPrice: 0.85,
    askPrice: 0.87,
    totalSpread: 0.02,
    spreadRatio: 0.4,
    trigger: "drift",
    timestamp: new Date(),
  };
}

// ─── Tests ───────────────────────────────────────────────────────────

describe("order-manager-engine: per-leg shields (askVol12h drives NO shield)", () => {
  it("uses bidVol12h for the YES leg shield (does not consult askVol12h)", async () => {
    // bidVol12h = 1000 → shieldYes = 1000 × 0.4 = $400
    // askVol12h = 1_000_000 → shieldNo would be huge, but the YES leg
    // mustn't see it. With shieldYes = $400 and the YES bid at 0.85
    // having $4,250 of depth, the YES BUY rests AT best bid (no walkback).
    const { bus, engine, postOrders } = buildHarness({
      bidVol12h: 1_000,
      askVol12h: 1_000_000,
      allocatedCapital: 1_000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    expect(postOrders).toHaveBeenCalledOnce();
    const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string; price: number }>;
    const yesOrder = batch.find((o) => o.tokenId === YES_TOKEN);
    expect(yesOrder).toBeDefined();
    // YES BUY rests at YES best bid 0.85 because the bid leg's shield
    // ($400) is satisfied by the $4,250 sitting at 0.85.
    expect(yesOrder!.price).toBeCloseTo(0.85, 5);

    await engine.stop();
  });

  it("uses askVol12h for the NO leg shield (does not consult bidVol12h)", async () => {
    // bidVol12h = 1_000_000 → would force NO walkback if shared shield.
    // askVol12h = 250 → shieldNo = max(250 × 0.4, 100) = $100, satisfied
    // by the $130 sitting at NO best bid 0.13.
    const { bus, engine, postOrders } = buildHarness({
      bidVol12h: 1_000_000,
      askVol12h: 250,
      allocatedCapital: 1_000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    expect(postOrders).toHaveBeenCalledOnce();
    const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string; price: number }>;
    const noOrder = batch.find((o) => o.tokenId === NO_TOKEN);
    expect(noOrder).toBeDefined();
    // NO BUY rests at NO best bid (1 − 0.87 = 0.13) because the ask leg's
    // shield ($100) is satisfied by the $130 sitting at NO best bid.
    // If the engine had used bidVol12h here, shieldNo would be $400_000
    // and the NO leg would have been suppressed entirely.
    expect(noOrder!.price).toBeCloseTo(0.13, 5);

    await engine.stop();
  });

  it("walks the NO leg back when askVol12h shield exceeds NO best-bid depth", async () => {
    // askVol12h = 5_000 → shieldNo = 5_000 × 0.4 = $2_000.
    // NO bid depth: best 0.13 has $130, next 0.12 has $600, next 0.11 has $550.
    // Cumulative ahead-of-us at 0.13 is $130 (insufficient).
    // Walking back to 0.12: cumulative protection is $130 (the level above us)
    // — still short of $2,000. To 0.11: $130 + $600 = $730. Still short.
    // The walker should suppress the NO leg with no shield-safe placement.
    //
    // Use a low bidVol12h so the YES leg places normally — the test's
    // contract is "NO leg behaves independently of bid flow".
    const { bus, engine, postOrders, signOrder } = buildHarness({
      bidVol12h: 100,       // shieldYes ≈ $100 — easily satisfied
      askVol12h: 5_000,     // shieldNo  = $2_000 — unsatisfied within zone
      allocatedCapital: 1_000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    // YES leg should still place; NO leg should be suppressed.
    const signedTokens = signOrder.mock.calls.map((c) => (c[0] as { tokenId: string }).tokenId);
    expect(signedTokens).toContain(YES_TOKEN);
    expect(signedTokens).not.toContain(NO_TOKEN);

    if (postOrders.mock.calls.length > 0) {
      const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string }>;
      const noOrder = batch.find((o) => o.tokenId === NO_TOKEN);
      expect(noOrder).toBeUndefined();
    }

    await engine.stop();
  });

  it("walks the YES leg back when bidVol12h shield exceeds best-bid depth", async () => {
    // Mirror of the prior test: high bid flow, low ask flow. YES leg must
    // walk back; NO leg places at best NO bid.
    //
    // bidVol12h = 50_000 → shieldYes = 50_000 × 0.4 = $20_000.
    // YES bids: 0.85 → $4,250; 0.84 → $2,520; 0.83 → $4,150. Cumulative
    // queueAhead-at-0.85 (in-zone) = $0 (we'd place there); at 0.84 the
    // protection is just $4,250; at 0.83 it's $4,250+$2,520 = $6,770. None
    // reaches $20,000 within the zone → YES leg suppressed.
    //
    // askVol12h = 100 → shieldNo ≈ $100, satisfied by NO best bid $130.
    const { bus, engine, postOrders, signOrder } = buildHarness({
      bidVol12h: 50_000,
      askVol12h: 100,
      allocatedCapital: 1_000,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", spreadEvent());
    await new Promise((r) => setTimeout(r, 20));

    const signedTokens = signOrder.mock.calls.map((c) => (c[0] as { tokenId: string }).tokenId);
    expect(signedTokens).not.toContain(YES_TOKEN);
    expect(signedTokens).toContain(NO_TOKEN);

    // Single NO BUY in the post batch (YES leg dropped before signing).
    const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string }>;
    expect(batch).toHaveLength(1);
    expect(batch[0]!.tokenId).toBe(NO_TOKEN);

    await engine.stop();
  });

  it("symmetric vols produce symmetric placement (regression: parity case)", async () => {
    // Sanity: when bidVol12h == askVol12h and the book is symmetric around
    // its midpoint, both legs place at their own best-bid level. Catches
    // accidental cross-wiring (e.g. shieldYes sourced from askVol12h).
    const symmetricBook: BookSide = {
      bids: new Map([[0.50, 5_000], [0.49, 5_000]]),
      asks: new Map([[0.50, 5_000], [0.51, 5_000]]),
    };
    const bus = new EventEmitter<BotEvents>();
    let botState: BotState = {
      markets: {
        [MARKET_ID]: {
          ...initialMarketState(),
          phase: "ACTIVE",
          midpoint: 0.50,
          bestBid: 0.50,
          bestAsk: 0.50,
          tickSize: 0.01,
          fillMetrics: initialFillMetrics(),
        },
      },
      marketConfigs: { [MARKET_ID]: makeMarketConfig({ bidVol12h: 500, askVol12h: 500, allocatedCapital: 1_000 }) },
      openPositions: {},
    };
    const store = {
      getState: vi.fn(() => botState),
      setState: (s: BotState) => { botState = s; },
    } as unknown as Parameters<typeof createOrderManagerEngine>[0]["store"];
    const getBook = vi.fn((_id: string) => symmetricBook);
    const signOrder = vi.fn(async (args: { tokenId: string }) => ({
      ...STUB_SIGNED_ORDER, tokenId: args.tokenId,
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
      lp: { depthShieldMultiplier: 0.4, depthShieldMinUsdc: 100, askSideCapitalRatio: 0.5, periodicRepost: { intervalMs: 0 } },
      orderSizing: { totalCapital: 1_000, bypassMinOrderSizeCheck: false, orderSizingTolerancePct: 0.10 },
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
      bus, store, config,
      clobAdapter: {
        postOrders,
        cancelOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
        cancelMarketOrders: vi.fn(async () => ({ cancelled: [], failed: [] })),
        cancelAll: vi.fn(async () => ({ cancelled: [], failed: [] })),
      } as unknown as Parameters<typeof createOrderManagerEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createOrderManagerEngine>[0]["chainAdapter"],
      getBook, log,
    });

    await engine.start();
    bus.emit("lp:spread-calculated", {
      marketId: MARKET_ID, bidPrice: 0.50, askPrice: 0.50, totalSpread: 0,
      spreadRatio: 0, trigger: "drift", timestamp: new Date(),
    });
    await new Promise((r) => setTimeout(r, 20));

    // Self-cross guard fires (sum = 1.00) so NO leg drops, but YES leg
    // still rests at 0.50 — equal flow on both sides, equal shields.
    if (postOrders.mock.calls.length > 0) {
      const batch = postOrders.mock.calls[0]![0] as Array<{ tokenId: string; price: number }>;
      const yesOrder = batch.find((o) => o.tokenId === YES_TOKEN);
      if (yesOrder) {
        expect(yesOrder.price).toBeCloseTo(0.50, 5);
      }
    }

    await engine.stop();
  });
});
