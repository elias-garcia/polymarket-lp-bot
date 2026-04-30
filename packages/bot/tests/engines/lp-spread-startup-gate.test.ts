/**
 * Regression tests for the lp-spread-engine startup gate.
 *
 * Risk: at boot we restore marketConfigs from the DB. Some of those persisted
 * markets may no longer be eligible (rewards ended, score dropped, market
 * resolved). If the spread engine starts emitting events on book updates
 * before the reward scanner has run its first scan and removed stale markets,
 * the order manager will place orders on outdated markets.
 *
 * Fix: the spread engine starts in a "not warmed up" state. It ignores all
 * midpoint:updated, market:phase-changed, and lp:dump-completed events until
 * the first `markets:refreshed` event arrives (emitted by the reward scanner
 * at the end of every scan). On the first refresh it flips the flag and runs
 * a startup sweep over the now-validated ACTIVE market set.
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents, LpSpreadCalculatedEvent } from "../../src/domain/events";
import type { MarketState, BotState } from "../../src/domain/state";
import { initialMarketState, initialFillMetrics } from "../../src/domain/state";
import { createLpSpreadEngine } from "../../src/engines/lp-spread-engine";
import type { BookSide } from "../../src/engines/data-feed-engine";

const MARKET_ID = "0xstartup" as const;
const TOKEN_ID = "token_yes_999";

function makeMarketState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.50,
    bestBid: 0.49,
    bestAsk: 0.51,
    tickSize: 0.01,
    fillMetrics: initialFillMetrics(),
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return {
    marketId: MARKET_ID,
    yesTokenId: TOKEN_ID,
    noTokenId: "token_no_888",
    negRisk: false,
    title: "Startup gate test",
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
  return { bus, engine, botState };
}

describe("lp-spread-engine: startup gate", () => {
  it("ignores midpoint:updated events received before first markets:refreshed", async () => {
    const liveBook: BookSide = {
      bids: new Map([[0.49, 5_000]]),
      asks: new Map([[0.51, 5_000]]),
    };
    const { bus, engine } = buildHarness(makeMarketState(), liveBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();
    engine.onReady?.();   // sweep should be a no-op pre-warmup

    bus.emit("midpoint:updated", {
      marketId: MARKET_ID,
      oldPrice: 0.50,
      newPrice: 0.50,
      bestBid: 0.49,
      bestAsk: 0.51,
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(0);

    await engine.stop();
  });

  it("ignores market:phase-changed events received before first markets:refreshed", async () => {
    const liveBook: BookSide = {
      bids: new Map([[0.49, 5_000]]),
      asks: new Map([[0.51, 5_000]]),
    };
    const { bus, engine } = buildHarness(makeMarketState(), liveBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();
    bus.emit("market:phase-changed", {
      marketId: MARKET_ID,
      oldPhase: "ELIGIBLE",
      newPhase: "ACTIVE",
      reason: "startup",
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(0);

    await engine.stop();
  });

  it("opens the gate and sweeps active markets when markets:refreshed first fires", async () => {
    const liveBook: BookSide = {
      bids: new Map([[0.49, 5_000]]),
      asks: new Map([[0.51, 5_000]]),
    };
    const { bus, engine, botState } = buildHarness(makeMarketState(), liveBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();
    engine.onReady?.();

    // No emissions yet — gate closed.
    expect(emitted).toHaveLength(0);

    // First reward-scanner run completes — gate opens.
    bus.emit("markets:refreshed", {
      markets: botState.marketConfigs,
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.marketId).toBe(MARKET_ID);
    expect(emitted[0]!.bidPrice).toBe(0.49);
    expect(emitted[0]!.askPrice).toBe(0.51);

    await engine.stop();
  });

  it("processes subsequent midpoint events normally after warmup", async () => {
    // Note: BookSide bids/asks are typed as ReadonlyMap, but they are real
    // Maps under the hood (data-feed mutates them in place). Cast here so the
    // test can simulate a book change.
    const bids = new Map<number, number>([[0.49, 5_000]]);
    const asks = new Map<number, number>([[0.51, 5_000]]);
    const liveBook: BookSide = { bids, asks };
    const { bus, engine, botState } = buildHarness(makeMarketState(), liveBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();

    // Warm up.
    bus.emit("markets:refreshed", {
      markets: botState.marketConfigs,
      timestamp: new Date(),
    });
    expect(emitted).toHaveLength(1);

    // Now mutate the live book and fire a midpoint update — should be processed.
    bids.clear();
    asks.clear();
    bids.set(0.48, 5_000);
    asks.set(0.52, 5_000);

    bus.emit("midpoint:updated", {
      marketId: MARKET_ID,
      oldPrice: 0.50,
      newPrice: 0.50,
      bestBid: 0.48,
      bestAsk: 0.52,
      timestamp: new Date(),
    });

    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.bidPrice).toBe(0.48);
    expect(emitted[1]!.askPrice).toBe(0.52);

    await engine.stop();
  });

  it("does not re-sweep on subsequent markets:refreshed events", async () => {
    const liveBook: BookSide = {
      bids: new Map([[0.49, 5_000]]),
      asks: new Map([[0.51, 5_000]]),
    };
    const { bus, engine, botState } = buildHarness(makeMarketState(), liveBook);

    const emitted: LpSpreadCalculatedEvent[] = [];
    bus.on("lp:spread-calculated", (e) => emitted.push(e));

    await engine.start();

    bus.emit("markets:refreshed", {
      markets: botState.marketConfigs,
      timestamp: new Date(),
    });
    expect(emitted).toHaveLength(1);

    // Second refresh — same prices, no book change. Should NOT emit again
    // (lastEmitted dedup also catches this, but the gate logic shouldn't
    // re-trigger the sweep either).
    bus.emit("markets:refreshed", {
      markets: botState.marketConfigs,
      timestamp: new Date(),
    });
    expect(emitted).toHaveLength(1);

    await engine.stop();
  });
});
