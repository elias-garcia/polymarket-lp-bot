/**
 * Regression tests for the stale bestBid/bestAsk bug in data-feed-engine.
 *
 * Root cause (Varillas/Mena incident):
 *   emitMidpointIfChanged only checked `mid !== market.midpoint`. When bestAsk
 *   dropped from 0.61→0.59 while bestBid stayed at 0.59, the new midpoint
 *   ((0.59+0.59)/2 = 0.59) happened to match the previously stored midpoint
 *   (also 0.59 from an earlier book state), so no event fired, state.bestAsk
 *   stayed at 0.61, and the cross-spread guard in order-manager used the wrong
 *   threshold.
 *
 * Fix: also emit when bestBid !== market.bestBid || bestAsk !== market.bestAsk,
 * even when the midpoint is numerically unchanged.
 */

import { describe, it, expect, vi } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents } from "../../src/domain/events";
import type { MarketState } from "../../src/domain/state";
import { initialMarketState, initialFillMetrics } from "../../src/domain/state";
import { createDataFeedEngine } from "../../src/engines/data-feed-engine";

// ─── Helpers ──────────────────────────────────────────────────────────────

const MARKET_ID = "0xabc123" as const;
const TOKEN_ID = "111000111";

/**
 * Build a MarketState fixture with specific bestBid, bestAsk, and midpoint.
 * All other fields default to initialMarketState().
 */
function makeMarketState(opts: {
  bestBid: number;
  bestAsk: number;
  midpoint: number;
}): MarketState {
  return {
    ...initialMarketState(),
    bestBid: opts.bestBid,
    bestAsk: opts.bestAsk,
    midpoint: opts.midpoint,
    phase: "ACTIVE",
    fillMetrics: initialFillMetrics(),
  };
}

/**
 * Creates a data-feed engine backed by mocked dependencies and returns:
 *   - the bus (so tests can spy on emitted events)
 *   - injectMessage: call this to push a WS message directly into the engine
 *     (bypasses WS — no actual network connection)
 *   - currentMarketState: mutable reference updated by each test
 */
function buildTestHarness(initialMarketSt: MarketState) {
  const bus = new EventEmitter<BotEvents>();

  // Allow tests to swap out the market state between calls
  let marketState = initialMarketSt;

  const store = {
    getState: () => ({
      markets: { [MARKET_ID]: marketState } as Record<string, MarketState>,
      marketConfigs: {
        [MARKET_ID]: {
          yesTokenId: TOKEN_ID,
          noTokenId: "999",
          negRisk: false,
          marketId: MARKET_ID,
          title: "Test Market",
          minOrderSize: 5,
          clobMinOrderSize: 5,
          rewardsMaxSpread: 0.05,
          ratePerDay: 100,
          competitiveness: 1.0,
          volume24h: 10000,
          bidVol24h: 5000,
          askVol24h: 5000,
          noQueueAheadUsdc: 0,
          shieldUsdcNo: 0,
          makerFeeRate: 0,
  allocatedCapital: 1000,
        },
      },
    }),
  } as unknown as Parameters<typeof createDataFeedEngine>[0]["store"];

  let capturedHandler: ((msg: unknown) => void) | undefined;
  const wsAdapter = {
    connect: vi.fn(async (_tokenIds: string[], handler: (msg: unknown) => void) => {
      capturedHandler = handler;
    }),
    disconnect: vi.fn(async () => undefined),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    isConnected: vi.fn(() => true),
    getSubscribedTokens: vi.fn(() => new Set<string>()),
  };

  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => log,
  } as unknown as Parameters<typeof createDataFeedEngine>[0]["log"];

  const engine = createDataFeedEngine({ bus, store, wsAdapter, log });

  async function start() {
    await engine.start();
    if (capturedHandler === undefined) throw new Error("WS handler not captured");
  }

  function injectMessage(msg: unknown) {
    if (capturedHandler === undefined) throw new Error("Call start() first");
    capturedHandler(msg);
  }

  function setMarketState(s: MarketState) {
    marketState = s;
  }

  return { bus, engine, start, injectMessage, setMarketState };
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe("data-feed-engine: emitMidpointIfChanged stale bestAsk regression", () => {
  it("emits midpoint:updated when bestAsk drops even if midpoint is numerically unchanged", async () => {
    // Reproduce the incident:
    //   Previous state: bestBid=0.57, bestAsk=0.61 → midpoint=0.59
    //   New book:       bestBid=0.59, bestAsk=0.59 → midpoint=0.59 (same!)
    //   Old guard would silently swallow this → state.bestAsk stays 0.61
    const prevState = makeMarketState({ bestBid: 0.57, bestAsk: 0.61, midpoint: 0.59 });
    const { bus, start, injectMessage } = buildTestHarness(prevState);

    const emitted: unknown[] = [];
    bus.on("midpoint:updated", (e) => emitted.push(e));

    await start();

    // Inject a best_bid_ask message reflecting the new, tighter book
    injectMessage({
      event_type: "best_bid_ask",
      market: MARKET_ID,
      asset_id: TOKEN_ID,
      best_bid: 0.59,
      best_ask: 0.59,
      hash: "hash1",
      timestamp: "1000",
    });

    expect(emitted).toHaveLength(1);
    const evt = emitted[0] as { bestBid: number; bestAsk: number; newPrice: number };
    expect(evt.bestBid).toBe(0.59);
    expect(evt.bestAsk).toBe(0.59);
    expect(evt.newPrice).toBe(0.59);
  });

  it("emits midpoint:updated when bestAsk tightens without midpoint change (book snapshot path)", async () => {
    // Another scenario: bestBid=0.57, bestAsk=0.63, mid=0.60
    // New book:         bestBid=0.57, bestAsk=0.63 — same → NO emit
    // Then:            bestBid=0.59, bestAsk=0.61, mid=0.60 — mid same, bid/ask differ → MUST emit
    const prevState = makeMarketState({ bestBid: 0.57, bestAsk: 0.63, midpoint: 0.60 });
    const { bus, start, injectMessage } = buildTestHarness(prevState);

    const emitted: unknown[] = [];
    bus.on("midpoint:updated", (e) => emitted.push(e));

    await start();

    // Inject book snapshot: bestBid=0.59, bestAsk=0.61 → mid=0.60 (same as state)
    injectMessage({
      event_type: "book",
      market: MARKET_ID,
      asset_id: TOKEN_ID,
      hash: "snap1",
      timestamp: "1000",
      bids: [
        { price: 0.59, size: 1000 },
        { price: 0.58, size: 2000 },
      ],
      asks: [
        { price: 0.61, size: 500 },
        { price: 0.62, size: 800 },
      ],
    });

    expect(emitted).toHaveLength(1);
    const evt = emitted[0] as { bestBid: number; bestAsk: number; newPrice: number };
    expect(evt.bestBid).toBe(0.59);
    expect(evt.bestAsk).toBe(0.61);
    // midpoint numerically same (0.60) but event should still fire to update state.bestBid/bestAsk
    expect(evt.newPrice).toBe(0.60);
  });

  it("does NOT emit when bestBid, bestAsk, and midpoint are all unchanged", async () => {
    const prevState = makeMarketState({ bestBid: 0.59, bestAsk: 0.61, midpoint: 0.60 });
    const { bus, start, injectMessage } = buildTestHarness(prevState);

    const emitted: unknown[] = [];
    bus.on("midpoint:updated", (e) => emitted.push(e));

    await start();

    injectMessage({
      event_type: "best_bid_ask",
      market: MARKET_ID,
      asset_id: TOKEN_ID,
      best_bid: 0.59,
      best_ask: 0.61,
      hash: "hash1",
      timestamp: "1000",
    });

    expect(emitted).toHaveLength(0);
  });

  it("emits when only bestBid changes (ask side stable)", async () => {
    // bestBid improves from 0.57→0.59 while bestAsk stays at 0.63
    // mid: 0.60 → 0.61 → definitely emits; but test is checking the other axis:
    // what if: bestBid 0.59→0.60, bestAsk stays at 0.61, mid 0.60→0.605 — emits due to mid change
    // The more interesting case for this guard: bestBid changes, mid also changes (easy) vs
    // bestBid changes but mid stays (hard — e.g. symmetric: bestBid 0.58→0.59, bestAsk 0.62→0.61)
    const prevState = makeMarketState({ bestBid: 0.58, bestAsk: 0.62, midpoint: 0.60 });
    const { bus, start, injectMessage } = buildTestHarness(prevState);

    const emitted: unknown[] = [];
    bus.on("midpoint:updated", (e) => emitted.push(e));

    await start();

    // bestBid 0.58→0.59, bestAsk 0.62→0.61 → mid stays 0.60, but bid/ask both change
    injectMessage({
      event_type: "best_bid_ask",
      market: MARKET_ID,
      asset_id: TOKEN_ID,
      best_bid: 0.59,
      best_ask: 0.61,
      hash: "hash1",
      timestamp: "1000",
    });

    expect(emitted).toHaveLength(1);
    const evt = emitted[0] as { bestBid: number; bestAsk: number };
    expect(evt.bestBid).toBe(0.59);
    expect(evt.bestAsk).toBe(0.61);
  });
});
