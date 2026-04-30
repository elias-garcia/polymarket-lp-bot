/**
 * Regression tests for lp-spread-engine reading bestBid/bestAsk from the LIVE
 * book (not from state).
 *
 * Historical bug: the engine read `market.bestBid` / `market.bestAsk` from the
 * state store. Those values lagged behind the actual WS book whenever the
 * midpoint happened to be numerically unchanged across a bid/ask move. The
 * engine would then emit `lp:spread-calculated` with stale prices, and the
 * order-manager would place orders based on them.
 *
 * Fix: the engine now reads bestBid/bestAsk directly from `getBook(marketId)`
 * and skips the cycle if the live book isn't yet available. state values are
 * never consulted for pricing.
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents, LpSpreadCalculatedEvent } from "../../src/domain/events";
import type { MarketState, BotState } from "../../src/domain/state";
import { initialMarketState, initialFillMetrics } from "../../src/domain/state";
import { createLpSpreadEngine } from "../../src/engines/lp-spread-engine";
import type { BookSide } from "../../src/engines/data-feed-engine";

const MARKET_ID = "0xbeef" as const;
const TOKEN_ID = "token_yes_001";

function makeMarketState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.60,
    bestBid: 0.57,   // deliberately stale
    bestAsk: 0.63,   // deliberately stale
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return {
    marketId: MARKET_ID,
    yesTokenId: TOKEN_ID,
    noTokenId: "token_no_002",
    negRisk: false,
    title: "Test",
    minOrderSize: 5,
    clobMinOrderSize: 5,
    rewardsMaxSpread: 0.05,
    ratePerDay: 100,
    competitiveness: 1,
    rewardScore: 100,
    maxPosition: 10_000,
    eventStartTime: null,
    volume24h: 10_000,
  bidVol12h: 5_000,
    askVol12h: 5_000,
    depthBidUsdc: 5_000,
    depthAskUsdc: 5_000,
    queueAheadUsdc: 0,
    noQueueAheadUsdc: 0,
    shieldUsdc: 1_000,
    shieldUsdcNo: 1_000,
    fillRisk: 0.1,
    marketShareFactor: 1,
    yesShareFactor: 1,
    noShareFactor: 1,
    expectedDailyReward: 100,
    expectedFillsPerDay: 2.4,
    dumpCostPerDay: 0,
    feeCostPerDay: 0,
    compositeScore: 100,
    makerFeeRate: 0,
  allocatedCapital: 1000,
    ...overrides,
  };
}

function buildHarness(marketState: MarketState, book: BookSide | undefined) {
  const bus = new EventEmitter<BotEvents>();
  const botState: BotState = {
    markets: { [MARKET_ID]: marketState },
    marketConfigs: { [MARKET_ID]: makeConfig() as unknown as BotState["marketConfigs"][string] },
    openPositions: {},
  };
  const store = {
    getState: vi.fn(() => botState),
  } as unknown as Parameters<typeof createLpSpreadEngine>[0]["store"];

  const getBook = vi.fn(() => book);
  const log = {
    info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
    child: () => log,
  } as unknown as Parameters<typeof createLpSpreadEngine>[0]["log"];

  const engine = createLpSpreadEngine({ bus, store, getBook, log });
  return { bus, engine };
}

describe("lp-spread-engine: uses live book (not state) for pricing", () => {
  it("emits bidPrice/askPrice from the LIVE book when state is stale", async () => {
    // State: bestBid=0.57, bestAsk=0.63 (stale). Live book shows 0.59/0.61.
    // The emitted spread must match the live values, not the state values.
    const marketState = makeMarketState({ bestBid: 0.57, bestAsk: 0.63 });
    const liveBook: BookSide = {
      bids: new Map([[0.59, 10_000], [0.58, 5_000]]),
      asks: new Map([[0.61, 800], [0.62, 1_000]]),
    };

    const { bus, engine } = buildHarness(marketState, liveBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();
    // Open the startup gate — the engine ignores all events until the first
    // `markets:refreshed` arrives from the reward scanner.
    bus.emit("markets:refreshed", { markets: {}, timestamp: new Date() });
    // Fire a midpoint:updated event (engine listens to it)
    bus.emit("midpoint:updated", {
      marketId: MARKET_ID,
      oldPrice: 0.60,
      newPrice: 0.60,
      bestBid: 0.59,
      bestAsk: 0.61,
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.bidPrice).toBe(0.59);   // ← from LIVE book, not state(0.57)
    expect(emitted[0]!.askPrice).toBe(0.61);   // ← from LIVE book, not state(0.63)

    await engine.stop();
  });

  it("skips emit when live book is unavailable (no fallback to state)", async () => {
    // Even though state has plausible bestBid/bestAsk, an empty book means we
    // haven't received any WS data for this market yet. Must not emit.
    const marketState = makeMarketState({ bestBid: 0.59, bestAsk: 0.61 });
    const emptyBook: BookSide = { bids: new Map(), asks: new Map() };

    const { bus, engine } = buildHarness(marketState, emptyBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();
    bus.emit("midpoint:updated", {
      marketId: MARKET_ID,
      oldPrice: 0.60,
      newPrice: 0.60,
      bestBid: 0.59,
      bestAsk: 0.61,
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(0);

    await engine.stop();
  });

  it("skips emit when getBook returns undefined", async () => {
    const marketState = makeMarketState({ bestBid: 0.59, bestAsk: 0.61 });

    const { bus, engine } = buildHarness(marketState, undefined);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();
    bus.emit("midpoint:updated", {
      marketId: MARKET_ID,
      oldPrice: 0.60,
      newPrice: 0.60,
      bestBid: 0.59,
      bestAsk: 0.61,
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(0);

    await engine.stop();
  });
});
