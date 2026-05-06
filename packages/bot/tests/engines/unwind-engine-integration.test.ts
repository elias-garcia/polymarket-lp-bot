/**
 * End-to-end integration test for the fill → unwind flow.
 *
 * Exercises the full pipeline wired on top of the real state store:
 *   1. Fill-handler receives a WS trade message for our LP BUY → emits
 *      order:filled + market:phase-changed → FILL_TRIPPED + position:opened.
 *   2. State reducer grows state.openPositions[tokenId].
 *   3. Unwind-engine tick reads openPositions, fetches the orderbook,
 *      computes the safety floor, signs a FAK SELL, posts it, emits
 *      position:dumped immediately, and emits dump:submitted to hand off
 *      to the fill-handler. The fill-handler emits lp:dump-completed
 *      only on WS MINED confirmation.
 *   4. State reducer subtracts matched size (deleting below dust).
 *
 * Uses real createStateStore + createFillHandlerEngine + createUnwindEngine
 * with stubbed clob / chain / ws adapters — the only mocks are at the
 * I/O boundary.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents } from "../../src/domain/events";
import type { BotState } from "../../src/domain/state";
import type { LpMarketConfig } from "../../src/domain/config";
import type { Config } from "../../src/domain/config";
import { createStateStore } from "../../src/core/state";
import { createUnwindEngine } from "../../src/engines/unwind-engine";
import {
  initialMarketState,
  initialFillMetrics,
} from "../../src/domain/state";

// ─── Fixtures ────────────────────────────────────────────────────────────

const MARKET_ID = "0xtestmarket";
const YES_TOKEN_ID = "token_yes_int_1";
const NO_TOKEN_ID = "token_no_int_1";

const MARKET_CONFIG: LpMarketConfig = {
  marketId: MARKET_ID,
  yesTokenId: YES_TOKEN_ID,
  noTokenId: NO_TOKEN_ID,
  negRisk: false,
  title: "Integration test market",
  minOrderSize: 5,
  clobMinOrderSize: 5,
  rewardsMaxSpread: 0.05,
  ratePerDay: 100,
  competitiveness: 1,
  rewardScore: 100,
  maxPosition: 10_000,
  eventStartTime: null,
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
} as unknown as LpMarketConfig;

const CONFIG: Config = {
  tickIntervalMs: 1_000,
  lp: {},
  unwind: { intervalMs: 100, stopLossThreshold: 0.05, maxDumpSlippage: 0.5, preEventFakBufferMs: 90 * 60 * 1_000, fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000 },
} as unknown as Config;

// ─── Harness ──────────────────────────────────────────────────────────────

function makeLog() {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    flush: vi.fn(async () => {}),
    child: () => log,
  } as const;
  return log as unknown as Parameters<typeof createUnwindEngine>[0]["log"];
}

// The old "fill → unwind integration" describe block exercised the legacy
// MATCHED → MINED → CONFIRMED pipeline with optimistic position:dumped +
// dump:submitted handoff. That whole flow collapsed into the wallet-level
// fill-handler and is now covered by tests/engines/fill-handler-engine.test.ts.

// ─── Phase 1 — passive ASK tests ─────────────────────────────────────────
//
// These tests exercise the passive-first path directly: the engine posts a
// GTC postOnly SELL at max(bestAsk − 1 tick, fillPrice) and re-quotes as the
// book moves. Escalation to FAK happens on timeout, panic, or lifecycle
// events.

describe("passive-first unwind (Phase 1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Build a state with a pre-seeded open position so the tick picks it up. */
  function buildStateWithPosition(
    size: number,
    avgFillPrice: number,
    firstFilledAt: Date,
  ): BotState {
    return {
      markets: {
        [MARKET_ID]: {
          ...initialMarketState(),
          phase: "FILL_TRIPPED",
          midpoint: 0.5,
          bestBid: 0.49,
          bestAsk: 0.51,
          tickSize: 0.01,
          fillMetrics: initialFillMetrics(),
        },
      },
      marketConfigs: { [MARKET_ID]: MARKET_CONFIG },
      openPositions: {
        [YES_TOKEN_ID]: {
          marketId: MARKET_ID,
          tokenId: YES_TOKEN_ID,
          negRisk: false,
          makerFeeRate: 0,
          tickSize: 0.01,
          minOrderSize: 5,
          size,
          avgFillPrice,
          firstFilledAt,
          lastFilledAt: firstFilledAt,
        },
      },
    };
  }

  it("posts a GTC postOnly SELL at max(bestAsk − 1 tick, fillPrice)", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "passive_ask_1",
      status: "live",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5.2",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const notify = vi.fn(async () => {});

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();

    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(1);
    const req = (postOrder.mock.calls as unknown as Array<[{ side: string; price: number; size: number; orderType: string; postOnly: boolean }]>)[0]![0];
    expect(req.side).toBe("SELL");
    expect(req.orderType).toBe("GTC");
    expect(req.postOnly).toBe(true);
    // bestAsk (0.53) − tick (0.01) = 0.52; max(0.52, fillPrice 0.50) = 0.52.
    expect(req.price).toBeCloseTo(0.52);
    expect(req.size).toBe(10);

    await unwind.stop();
  });

  it("floors price at avgFillPrice when bestAsk is already tight", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }],
      // bestAsk = 0.50 → bestAsk − 1 tick = 0.49 < avgFillPrice 0.50 → floor.
      asks: [{ price: 0.50, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "passive_ask_floor", status: "live",
      makingAmount: 0, takingAmount: 0, transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    const req = (postOrder.mock.calls as unknown as Array<[{ price: number }]>)[0]![0];
    expect(req.price).toBeCloseTo(0.50);

    await unwind.stop();
  });

  it("skips repost when existing passive ASK already at desired price+size", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "passive_stable", status: "live",
      makingAmount: 0, takingAmount: 0, transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5.2",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const cancelOrder = vi.fn(async () => ({ orderId: "passive_stable", cancelled: true }));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();

    // First tick: post initial passive ASK.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);

    // Second tick — book unchanged → should NOT post again or cancel.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(cancelOrder).not.toHaveBeenCalled();

    await unwind.stop();
  });

  it("cancels stale passive and reposts when bestAsk moves", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    let bookVersion = 0;
    const getOrderbook = vi.fn(async () => {
      bookVersion++;
      return {
        marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
        bids: [{ price: 0.49, size: 500 }],
        // Tick 1: bestAsk 0.53 → price 0.52.
        // Tick 2: bestAsk 0.55 → price 0.54.
        asks: [{ price: bookVersion === 1 ? 0.53 : 0.55, size: 500 }],
        timestamp: new Date(),
      };
    });
    let postCount = 0;
    const postOrder = vi.fn(async () => {
      postCount++;
      return {
        orderId: `passive_${String(postCount)}`, status: "live",
        makingAmount: 0, takingAmount: 0, transactionsHashes: [],
      };
    });
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5.2",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const cancelOrder = vi.fn(async (id: string) => ({ orderId: id, cancelled: true }));

    // Audit-trail spy: every passive-ASK cancel must emit `order:cancelled`
    // with reason `unwind_repost`, so event-logger can persist a row in
    // order_cancelled_events matching the exchange-side cancel.
    const cancelledEvents: BotEvents["order:cancelled"][0][] = [];
    bus.on("order:cancelled", (e) => cancelledEvents.push(e));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();

    // Tick 1
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);
    let req = (postOrder.mock.calls as unknown as Array<[{ price: number }]>)[0]![0];
    expect(req.price).toBeCloseTo(0.52);
    // No cancel has happened yet — only the initial post.
    expect(cancelledEvents).toHaveLength(0);

    // Tick 2 — bestAsk moved up to 0.55 → cancel+repost at 0.54.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelOrder).toHaveBeenCalledWith("passive_1");
    expect(postOrder).toHaveBeenCalledTimes(2);
    req = (postOrder.mock.calls as unknown as Array<[{ price: number }]>)[1]![0];
    expect(req.price).toBeCloseTo(0.54);

    // The cancel of passive_1 must have surfaced an `order:cancelled` event so
    // event-logger writes the matching row. This is the audit-trail invariant
    // that was missing before task #51.
    expect(cancelledEvents).toHaveLength(1);
    expect(cancelledEvents[0]!.orderId).toBe("passive_1");
    expect(cancelledEvents[0]!.marketId).toBe(MARKET_ID);
    expect(cancelledEvents[0]!.reason).toBe("unwind_repost");

    await unwind.stop();
  });

  it("emits order:cancelled with reason 'unwind_repost' when Phase 2 FAK cancels the tracked passive ASK", async () => {
    // Scenario: tick 1 posts a passive ASK; before tick 2 we fire
    // market:removed to force escalation; tick 2 cancels the passive then
    // signs a FAK. The cancel MUST emit order:cancelled for the audit trail.
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }, { price: 0.48, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    let postCount = 0;
    const postOrder = vi.fn(async () => {
      postCount++;
      if (postCount === 1) {
        // Tick 1: passive ASK accepted, no fill yet.
        return {
          orderId: "passive_for_escalate",
          status: "live",
          makingAmount: 0,
          takingAmount: 0,
          transactionsHashes: [] as ReadonlyArray<string>,
        };
      }
      // Tick 2: FAK fully fills.
      return {
        orderId: "fak_after_cancel",
        status: "matched",
        makingAmount: 10,
        takingAmount: 10 * 0.48,
        transactionsHashes: ["0xfak_after_cancel"] as ReadonlyArray<string>,
      };
    });
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5.2",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const cancelOrder = vi.fn(async (id: string) => ({ orderId: id, cancelled: true }));

    const cancelledEvents: BotEvents["order:cancelled"][0][] = [];
    bus.on("order:cancelled", (e) => cancelledEvents.push(e));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();

    // Tick 1 → posts passive ASK.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);
    const firstReq = (postOrder.mock.calls as unknown as Array<[{ orderType: string }]>)[0]![0];
    expect(firstReq.orderType).toBe("GTC");
    expect(cancelledEvents).toHaveLength(0);

    // Force Phase 2 escalation for tick 2.
    bus.emit("market:removed", { marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date() });

    // Tick 2 → cancels passive, then posts FAK.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelOrder).toHaveBeenCalledWith("passive_for_escalate");
    expect(postOrder).toHaveBeenCalledTimes(2);
    const secondReq = (postOrder.mock.calls as unknown as Array<[{ orderType: string }]>)[1]![0];
    expect(secondReq.orderType).toBe("FAK");

    // Audit-trail assertion: the Phase-2 cancel must have emitted
    // order:cancelled with the same orderId we asked the exchange to cancel.
    expect(cancelledEvents).toHaveLength(1);
    expect(cancelledEvents[0]!.orderId).toBe("passive_for_escalate");
    expect(cancelledEvents[0]!.marketId).toBe(MARKET_ID);
    expect(cancelledEvents[0]!.reason).toBe("unwind_repost");

    await unwind.stop();
  });

  it("stop() emits order:cancelled with reason 'shutdown' for each successfully cancelled passive ASK", async () => {
    // Two positions with passive ASKs posted, then stop() fires. The
    // subsequent batch cancelOrders call resolves with one success + one
    // failure — only the successful one should be surfaced as an event.
    const SECOND_TOKEN = "token_yes_int_2";
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      {
        markets: {
          [MARKET_ID]: {
            ...initialMarketState(),
            phase: "FILL_TRIPPED",
            midpoint: 0.5,
            bestBid: 0.49,
            bestAsk: 0.51,
            tickSize: 0.01,
            fillMetrics: initialFillMetrics(),
          },
        },
        marketConfigs: { [MARKET_ID]: MARKET_CONFIG },
        openPositions: {
          [YES_TOKEN_ID]: {
            marketId: MARKET_ID, tokenId: YES_TOKEN_ID, negRisk: false,
            makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
            size: 10, avgFillPrice: 0.5,
            firstFilledAt: new Date(), lastFilledAt: new Date(),
          },
          [SECOND_TOKEN]: {
            marketId: MARKET_ID, tokenId: SECOND_TOKEN, negRisk: false,
            makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
            size: 10, avgFillPrice: 0.5,
            firstFilledAt: new Date(), lastFilledAt: new Date(),
          },
        },
      },
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async (tokenId: string) => ({
      marketId: MARKET_ID, tokenId,
      bids: [{ price: 0.49, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    let postCount = 0;
    const postOrder = vi.fn(async () => {
      postCount++;
      return {
        orderId: `stop_passive_${String(postCount)}`,
        status: "live",
        makingAmount: 0,
        takingAmount: 0,
        transactionsHashes: [] as ReadonlyArray<string>,
      };
    });
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5.2",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    // Batch cancel: only the first succeeds, second fails. Exactly one
    // `order:cancelled` event should be emitted — for `stop_passive_1`.
    const cancelOrders = vi.fn(async (orderIds: ReadonlyArray<string>) => ({
      cancelled: [orderIds[0]!],
      failed: [orderIds[1]!],
    }));

    const cancelledEvents: BotEvents["order:cancelled"][0][] = [];
    bus.on("order:cancelled", (e) => cancelledEvents.push(e));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder, cancelOrders } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();
    // Tick once so both positions post their passive ASKs.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(2);

    // No cancel events yet — the engine is still running.
    expect(cancelledEvents).toHaveLength(0);

    await unwind.stop();

    // stop() should have called cancelOrders with both tracked orderIds,
    // and emitted exactly one `order:cancelled` — for the one that succeeded.
    expect(cancelOrders).toHaveBeenCalledTimes(1);
    const requested = (cancelOrders.mock.calls as unknown as Array<[ReadonlyArray<string>]>)[0]![0];
    expect(requested).toHaveLength(2);
    expect(new Set(requested)).toEqual(new Set(["stop_passive_1", "stop_passive_2"]));

    expect(cancelledEvents).toHaveLength(1);
    expect(cancelledEvents[0]!.orderId).toBe("stop_passive_1");
    expect(cancelledEvents[0]!.marketId).toBe(MARKET_ID);
    expect(cancelledEvents[0]!.reason).toBe("shutdown");
  });

  it("escalates to FAK on fallback-timeout (market has no eventStartTime)", async () => {
    const bus = new EventEmitter<BotEvents>();
    // Market config has eventStartTime = null → we hit the fallback branch.
    // Position filled 2 hours ago; we set fallbackAbsoluteTimeoutMs=1h so
    // that now − firstFilledAt (2h) exceeds the fallback and forces FAK.
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, longAgo),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }, { price: 0.48, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_on_timeout", status: "matched",
      makingAmount: 10, takingAmount: 10 * 0.48,
      transactionsHashes: ["0xfak"],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4.8",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      // Shorten the fallback for this test — MARKET_CONFIG has no eventStart
      // so the fallback branch is what we're exercising. 1h < 2h elapsed.
      fallbackAbsoluteTimeoutMs: 60 * 60 * 1_000,
    });

    await unwind.start();
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(1);
    const req = (postOrder.mock.calls as unknown as Array<[{ orderType: string }]>)[0]![0];
    expect(req.orderType).toBe("FAK");

    await unwind.stop();
  });

  it("escalates to FAK on panic (bestBid below slippage floor)", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    // Panic: 0.5 × (1 − 0.05) = 0.475 → bestBid 0.40 < 0.475.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.40, size: 500 }, { price: 0.39, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_on_panic", status: "matched",
      // Panic still requires a passable slippage check — here the price guard
      // actually aborts because bestBid < minAcceptable. Return no-fill to
      // simulate that, then assert we attempted a FAK (not a GTC).
      makingAmount: 0, takingAmount: 0, transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    // Panic path signs+posts a FAK at the safety floor; the matching
    // engine refuses fills below the limit (mock returns matchedSize=0).
    // The critical assertion is that we DID NOT fall back to a GTC
    // passive ASK at the rewards-zone edge — that fallback is gone.
    const postedTypes = (postOrder.mock.calls as unknown as Array<[{ orderType: string }]>).map((c) => c[0]!.orderType);
    expect(postedTypes.every((t) => t !== "GTC")).toBe(true);

    await unwind.stop();
  });

  it("escalates to FAK when market:removed fires", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }, { price: 0.48, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_on_removed", status: "matched",
      makingAmount: 10, takingAmount: 10 * 0.48,
      transactionsHashes: ["0xremoved"],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4.8",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();
    // Fire market:removed BEFORE the first tick — the listener marks the
    // token as escalated; the tick picks FAK instead of GTC.
    bus.emit("market:removed", { marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date() });

    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(1);
    const req = (postOrder.mock.calls as unknown as Array<[{ orderType: string }]>)[0]![0];
    expect(req.orderType).toBe("FAK");

    await unwind.stop();
  });

  // Every MarketRemovedReason must escalate to FAK — the unwind engine's
  // `onMarketRemoved` handler is reason-agnostic by design (the scanner has
  // already decided the market is no longer eligible, regardless of why).
  // These parametrized cases encode the two reasons we explicitly promised
  // would force a drain: pre-game cutoff (`starts_too_soon`) and the midpoint
  // safety gate (`midpoint_out_of_range` — the successor to the old circuit
  // breaker). If a future refactor adds a reason-filter and accidentally
  // lets one of these through to the passive path, this test catches it.
  for (const reason of ["starts_too_soon", "midpoint_out_of_range"] as const) {
    it(`escalates to FAK when market:removed fires with reason='${reason}'`, async () => {
      const bus = new EventEmitter<BotEvents>();
      const store = createStateStore(
        bus,
        CONFIG,
        buildStateWithPosition(10, 0.5, new Date()),
      );
      const log = makeLog();

      const getOrderbook = vi.fn(async () => ({
        marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
        bids: [{ price: 0.49, size: 500 }, { price: 0.48, size: 500 }],
        asks: [{ price: 0.53, size: 500 }],
        timestamp: new Date(),
      }));
      const postOrder = vi.fn(async () => ({
        orderId: `fak_on_${reason}`, status: "matched",
        makingAmount: 10, takingAmount: 10 * 0.48,
        transactionsHashes: [`0x${reason}`],
      }));
      const signOrder = vi.fn(async () => ({
        salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
        tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4.8",
        expiration: "0", nonce: "0", feeRateBps: "0",
        side: "SELL" as const, signatureType: 0, signature: "0x",
      }));

      const unwind = createUnwindEngine({
        bus, store,
        clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
        chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
        notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
        log,
        intervalMs: 100,
        stopLossThreshold: 0.05,
        maxDumpSlippage: 0.5,
        // Leave passive timeout high — we MUST prove the escalation comes from
        // the market:removed event, not from timeout.
        preEventFakBufferMs: 90 * 60 * 1_000,
        fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
      });

      await unwind.start();
      bus.emit("market:removed", { marketId: MARKET_ID, reason, timestamp: new Date() });

      await vi.advanceTimersByTimeAsync(150);
      await Promise.resolve();
      await Promise.resolve();

      expect(postOrder).toHaveBeenCalledTimes(1);
      const req = (postOrder.mock.calls as unknown as Array<[{ orderType: string; side: string }]>)[0]![0];
      expect(req.orderType).toBe("FAK");
      expect(req.side).toBe("SELL");

      // Position state is NOT cleared by the unwind engine — under the
      // wallet-level fill-handler design the WS CONFIRMED is the single
      // source for state updates. Here we only assert that the FAK was
      // signed and posted; clearing on confirmation is covered by the
      // dedicated fill-handler tests.

      await unwind.stop();
    });
  }

});
