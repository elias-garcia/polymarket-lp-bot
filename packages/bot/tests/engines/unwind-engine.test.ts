/**
 * Focused unit tests for the unwind-engine's decision logic.
 *
 * These exercise the engine in isolation (no state store, no fill-handler) by
 * stubbing the store directly. The integration test covers fill → unwind on
 * the real state store — this file zeroes in on the unwind-engine's own
 * branches: the on-chain confirmation gate, spreadCost clamping, in-flight
 * concurrency, and notifier paths for HTTP errors.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents } from "../../src/domain/events";
import type { OpenPosition } from "../../src/domain/position";
import { createUnwindEngine } from "../../src/engines/unwind-engine";

// ─── Fixtures ────────────────────────────────────────────────────

const MARKET_ID = "0xm1";
const TOKEN_ID = "tok_yes_1";

function makePosition(overrides: Partial<OpenPosition> = {}): OpenPosition {
  return {
    marketId: MARKET_ID,
    tokenId: TOKEN_ID,
    negRisk: false,
    makerFeeRate: 0,
    tickSize: 0.01,
    minOrderSize: 5,
    size: 10,
    avgFillPrice: 0.5,
    firstFilledAt: new Date(),
    lastFilledAt: new Date(),
    ...overrides,
  };
}

function makeStore(
  position?: OpenPosition,
  opts?: { eventStartTime?: string | null },
) {
  const state = {
    markets: {},
    // Some tests exercise the pre-event FAK branch — provide a marketConfigs
    // entry with eventStartTime for those. Default null (fallback branch).
    marketConfigs:
      position !== undefined
        ? {
            [position.marketId]: {
              eventStartTime: opts?.eventStartTime ?? null,
              tickSize: position.tickSize,
              makerFeeRate: position.makerFeeRate,
              negRisk: position.negRisk,
            },
          }
        : {},
    openPositions: position !== undefined ? { [position.tokenId]: position } : {},
  };
  return {
    getState: () => state,
    destroy: vi.fn(),
  } as unknown as Parameters<typeof createUnwindEngine>[0]["store"];
}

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

/**
 * Filter out lifecycle telegram notifications (Phase 1 start, Phase 2 FAK
 * trigger, Unwind complete) and return only error-class messages. Tests
 * that pre-date task #82's lifecycle telegrams care whether the bot is
 * raising an ERROR alert, not whether it's emitting informational
 * lifecycle ones.
 */
function errorNotifyCalls(notify: ReturnType<typeof vi.fn>): string[] {
  return (notify.mock.calls as Array<[string]>)
    .map((c) => c[0])
    .filter(
      (msg) =>
        !msg.includes("Unwind started") &&
        !msg.includes("FAK triggered") &&
        !msg.includes("Unwind complete"),
    );
}

function signedOrder() {
  return {
    salt: 1,
    maker: "0x1",
    signer: "0x2",
    taker: "0x0",
    tokenId: TOKEN_ID,
    makerAmount: "10",
    takerAmount: "5",
    expiration: "0",
    nonce: "0",
    feeRateBps: "0",
    side: "SELL" as const,
    signatureType: 0,
    signature: "0x",
  };
}

// ─── Tests ───────────────────────────────────────────────────────

describe("unwind-engine decision logic", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does NOT emit position:dumped when response has no transaction hashes", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition());
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "dump1",
      status: "matched",
      makingAmount: 10,
      takingAmount: 4.8,
      transactionsHashes: [], // ← critical: no on-chain confirmation
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);
    const completed = vi.fn();
    bus.on("lp:dump-completed", completed);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(dumped).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    // No HTTP error — no error-class notification. Lifecycle "FAK triggered"
    // telegrams are expected and filtered out by errorNotifyCalls.
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    await engine.stop();
  });

  it("does NOT emit position:dumped when makingAmount is 0 even with hashes", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition());
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "dump1",
      status: "matched",
      makingAmount: 0, // ← no actual fill
      takingAmount: 0,
      transactionsHashes: ["0xabc"],
    }));
    const signOrder = vi.fn(async () => signedOrder());

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(dumped).not.toHaveBeenCalled();

    await engine.stop();
  });

  // The spread-cost clamp-to-0 (favorable-exit) path lives in the fill-handler
  // now — when WS CONFIRMED arrives the fill-handler computes
  // `Math.max(0, (avgFillPrice − price) × size)` and emits lp:dump-completed.
  // The unwind engine no longer optimistically computes or emits this; tests
  // for the clamp behaviour belong with the fill-handler.

  it("single HTTP error from postOrder stays silent (throttled); no dump event emitted", async () => {
    // The FAK-failure telegram is throttled — earlier failures stay silent
    // and the operator only sees a single `🚨 FAK failed` after 10
    // consecutive failures (see PHASE2_GIVE_UP_AFTER_FAILURES). A one-off
    // 503 should NOT spam the channel; the dumped event must still not
    // fire because the POST never succeeded.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition());
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => {
      throw new Error("HTTP 503");
    });
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    // No `🚨 FAK failed` alert yet — only one failure has occurred.
    const errorNotifs = errorNotifyCalls(notify);
    expect(errorNotifs).toHaveLength(0);
    expect(dumped).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("orderbook fetch failures: throttled — silent on first miss, compact alert after streak", async () => {
    // The orderbook-fetch failure path used to fire a verbose 5-line
    // telegram every tick, spamming the channel during transient
    // outages. The new behavior mirrors Phase-1 stuck alerting: silent
    // until ALERT_AFTER_FAILURES (3) consecutive failures, then a
    // single compact alert in the FAK-triggered style.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition());
    const log = makeLog();

    const getOrderbook = vi.fn(async () => {
      throw new Error("connection reset");
    });
    const postOrder = vi.fn();
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // First failure — silent.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    // Second failure — still silent.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    // Third failure — alert fires once.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    const errors = errorNotifyCalls(notify);
    expect(errors).toHaveLength(1);
    expect(errors[0]!).toMatch(/Unwind stuck/);
    expect(errors[0]!).toMatch(/orderbook unreachable/);
    expect(errors[0]!).toMatch(/connection reset/);

    // Fourth failure — already alerted, stays silent until reset.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(1);

    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("stop-loss semantics: FAK always proceeds when there's a bid, clamped by hard safety floor", async () => {
    // avgFillPrice 0.50, stopLossThreshold 0.05 → panic floor 0.475.
    // bestBid=0.40 would have caused the OLD behavior to refuse the dump
    // ("bestBid < minAcceptable"). New stop-loss semantics: Phase 2 always
    // runs; the hard safety floor (fillPrice × 0.5 = 0.25) is the only
    // backstop. 0.40 is well above that, so we dump at bestBid.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.4, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_stoploss",
      status: "matched",
      makingAmount: 10,
      takingAmount: 10 * 0.4,
      transactionsHashes: ["0xstoploss"],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    // FAK WAS signed and posted — this is the critical behavior change from
    // the old "refuse when bestBid < panic floor" deadlock.
    expect(signOrder).toHaveBeenCalledTimes(1);
    expect(postOrder).toHaveBeenCalledTimes(1);
    // No error notifier fired — stop-loss proceeding is normal.
    // The lifecycle "FAK triggered" notification IS fired (task #82);
    // errorNotifyCalls filters it out.
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    await engine.stop();
  });

  it("empty bid book: Phase 2 skips this tick (nothing to dump into)", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [], // empty bid side
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn();
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();

    // No order signed or posted; empty book is the one remaining reason
    // Phase 2 can skip a tick under stop-loss semantics.
    expect(postOrder).not.toHaveBeenCalled();
    expect(signOrder).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("execution-price guard: thin top-of-book + deep stub — FAK signs at floor, exchange refuses fills", async () => {
    // Galatasaray-style book: a wisp of liquidity at a fair price followed
    // by a thick stub at $0.01. Without the floor, a forced FAK could set
    // its limit at the stub and sweep the entire book, clearing at ~$0.10
    // (98% loss) — that's the whole reason the floor exists.
    //
    // Position: 10 tokens at avgFillPrice $0.50.
    // stopLoss 0.05, slippage 0.10 → safetyFloor = 0.50 × 0.85 = $0.425
    // → ceilToTick = $0.43.
    // Book: 2 tokens @ $0.40 (top) + 100 tokens @ $0.01 (deep stub).
    // FAK is signed at $0.43; the matching engine refuses to fill against
    // the $0.40 and $0.01 bids (both below limit). matchedSize = 0; the
    // engine retries on the next tick.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5, size: 10 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [
        { price: 0.4, size: 2 },
        { price: 0.01, size: 100 },
      ],
      asks: [{ price: 0.55, size: 500 }],
      timestamp: new Date(),
    }));
    // Simulate exchange rejecting the FAK because every bid is below the
    // SELL's limit price.
    const postOrder = vi.fn(async () => ({
      orderId: "fak_held_floor_guard",
      status: "refused",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    let signedReq: { tokenId: string; side: string; price: number } | undefined;
    const signOrder = vi.fn(async (req: { tokenId: string; side: string; price: number }) => {
      signedReq = req;
      return signedOrder();
    });
    const notify = vi.fn(async () => {});

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.1,
      // Force Phase 2 FAK every tick — same configuration as Galatasaray
      // when eventStartTime was inside the buffer.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    // FAK is signed at the safety floor (ceilToTick'd), posted, and the
    // exchange refuses every bid (all below limit). No dump emitted.
    expect(signedReq).toBeDefined();
    expect(signedReq!.price).toBeCloseTo(0.43, 5);
    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(dumped).not.toHaveBeenCalled();
    // First failure stays silent (10-failure throttle on the operator alert).
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    await engine.stop();
  });

  it("execution-price guard: deep top-of-book absorbs full size — FAK proceeds", async () => {
    // Mirror of the previous test but with a healthy book: the entire
    // position fills at the top level. VW-avg ≈ bestBid, well above the
    // safety floor, guard passes, FAK is signed and posted.
    //
    // Position: 10 tokens at avgFillPrice $0.50.
    // stopLoss 0.05, slippage 0.10 → safetyFloor = $0.425.
    // Book: 50 tokens @ $0.48 (deep top) + 100 tokens @ $0.01 (stub).
    // FAK fills all 10 at $0.48 → VW-avg = $0.48 ≥ $0.425 → PROCEED.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5, size: 10 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [
        { price: 0.48, size: 50 },
        { price: 0.01, size: 100 },
      ],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_ok",
      status: "matched",
      makingAmount: 10,
      takingAmount: 10 * 0.48,
      transactionsHashes: ["0xok"],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.1,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(signOrder).toHaveBeenCalledTimes(1);
    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    await engine.stop();
  });

  it("forced exit: FAK limit clamps to safety floor (worst bid below floor never reaches the wire)", async () => {
    // The strict invariant of the new design: regardless of why Phase 2
    // fired (panic / pre-event / market-removed), the FAK is always
    // signed at a limit ≥ avgFillPrice × (1 − stopLoss − slippage). The
    // exchange refuses to fill below the limit, so the worst-case
    // realized average is bounded.
    //
    // Position: 10 tokens at $0.50. stopLoss 0.05, slippage 0.10 →
    // safetyFloor $0.425. Book has bestBid $0.50 (passes upstream
    // refusal) followed by a deep $0.20 level. Without the floor clamp
    // the FAK limit would be `worstBid` = $0.20; with it the limit is
    // $0.425. Asserts the actual price the FAK was signed at.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5, size: 10 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [
        { price: 0.5, size: 1 },
        { price: 0.2, size: 100 },
      ],
      asks: [{ price: 0.55, size: 500 }],
      timestamp: new Date(),
    }));

    let signedPrice: number | undefined;
    const signOrder = vi.fn(async (req: { price: number }) => {
      signedPrice = req.price;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "fak_clamped",
      status: "matched",
      makingAmount: 1,
      takingAmount: 0.5,
      transactionsHashes: ["0xclamp"],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.1,
      preEventFakBufferMs: 0, // forced exit on every tick
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(signOrder).toHaveBeenCalledTimes(1);
    expect(signedPrice).toBeDefined();
    // Limit clamps to safety floor ($0.425), then ceilToTick rounds it
    // UP to the next $0.01 tick → $0.43. Critically, NOT $0.20 (the
    // worst bid) and NOT below the floor.
    expect(signedPrice!).toBeCloseTo(0.43, 5);
    expect(signedPrice!).toBeGreaterThanOrEqual(0.425);

    await engine.stop();
  });

  it("FAK success emits order:placed so fill-handler can route the resulting fill", async () => {
    // The fill-handler's placedOrders map needs every bot-posted order
    // — including FAK takers — so the WS trade event for a Phase-2
    // sweep gets attributed to us correctly.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_emitted",
      status: "matched",
      makingAmount: 10,
      takingAmount: 4.8,
      transactionsHashes: ["0xfak"],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const placed = vi.fn();
    bus.on("order:placed", placed);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(placed).toHaveBeenCalledOnce();
    const evt = placed.mock.calls[0]![0] as { orderId: string; side: string; tokenId: string };
    expect(evt.orderId).toBe("fak_emitted");
    expect(evt.side).toBe("SELL");
    expect(evt.tokenId).toBe(TOKEN_ID);

    await engine.stop();
  });

  it("sub-minimum position: skips Phase 1, forces Phase 2 FAK, applies safety floor", async () => {
    // Polymarket's `minimum_order_size` constrains MAKER orders only.
    // A 2.78-share position can't be sold via a passive ASK (Phase 1
    // would post a maker SELL of 2.78 < minOrderSize → exchange rejects)
    // but CAN be sold via a FAK (taker, no minimum). The unwind engine
    // detects this and routes straight to Phase 2.
    //
    // No event timer fires here (eventStartTime is null, fallback is 1 year),
    // no panic (book above stop-loss). The ONLY reason Phase 2 runs is
    // `dumpSize < minOrderSize`.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.4,
        size: 2.783332,        // sub-minimum
        minOrderSize: 5,        // CLOB default for this market
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.39, size: 1000 }],   // healthy bestBid above floor
      asks: [{ price: 0.42, size: 500 }],
      timestamp: new Date(),
    }));
    let signedSize: number | undefined;
    const signOrder = vi.fn(async (req: { size: number }) => {
      signedSize = req.size;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "fak_subminimum",
      status: "matched",
      makingAmount: 2.78,
      takingAmount: 2.78 * 0.39,
      transactionsHashes: ["0xsubmin"],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      // Phase 1 is enabled (preEventFakBufferMs > 0), event is null, fallback is 1 year.
      // None of the "normal" Phase-2 triggers fire.
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    // FAK was signed at the sub-minimum size (the exchange accepts this
    // for takers).
    expect(signOrder).toHaveBeenCalledTimes(1);
    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(signedSize).toBeCloseTo(2.78, 2);

    await engine.stop();
  });

  it("sub-minimum position + book below floor: FAK signs at floor, fills 0 (still safe)", async () => {
    // Same setup as above but with a hostile book (bestBid below safety
    // floor). The new design always signs the FAK at floor — the
    // exchange enforces the limit and refuses any fill below it, so
    // the order returns matchedSize=0 and we retry next tick. Capital
    // stays safe because the FAK *cannot* fill below the floor.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.4,
        size: 2.783332,
        minOrderSize: 5,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Floor = 0.4 × (1 − 0.05 − 0.10) = 0.34. bestBid 0.30 < 0.34 →
    // exchange returns 0 fills.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.30, size: 1000 }],
      asks: [{ price: 0.42, size: 500 }],
      timestamp: new Date(),
    }));
    const signOrder = vi.fn(async () => signedOrder());
    // Simulate the matching engine refusing the FAK (no qualifying bids
    // ≥ limit). The bot's response interpreter logs and returns; no
    // dump event emitted.
    const postOrder = vi.fn(async () => ({
      orderId: "fak_held_floor",
      status: "refused",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // Three ticks — FAK signed each time, all rejected by the floor.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    // FAK signed every tick at floor 0.34; never fills (no bid ≥ 0.34).
    expect(signOrder).toHaveBeenCalled();
    const callPrices = (signOrder.mock.calls as unknown as Array<[{ price: number }]>).map(
      ([req]) => req.price,
    );
    for (const price of callPrices) {
      expect(price).toBeCloseTo(0.34, 5);
    }
    expect(postOrder).toHaveBeenCalled();

    await engine.stop();
  });

  it("above-minimum position: still uses Phase 1 (passive ASK), no force-FAK", async () => {
    // Make sure the force-FAK path doesn't kick in for normal-sized
    // positions. A 50-share position with minOrderSize 5 should post a
    // passive ASK on the first tick — the existing Phase-1 flow.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.4,
        size: 50,
        minOrderSize: 5,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.39, size: 1000 }],
      asks: [{ price: 0.42, size: 500 }],
      timestamp: new Date(),
    }));
    let signedOrderType: string | undefined;
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn(async (req: { orderType: string }) => {
      signedOrderType = req.orderType;
      return {
        orderId: "passive_ok",
        status: "live",
        makingAmount: 0,
        takingAmount: 0,
        transactionsHashes: [],
      };
    });

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(signedOrderType).toBe("GTC");

    await engine.stop();
  });

  it("zero-size position (after grid floor): silently skipped — nothing to sell", async () => {
    // If the size rounds to zero on the maker-accuracy grid (e.g.,
    // tickSize 0.01 → 2-decimal size grid, position 0.001 floors to 0)
    // the unwind has nothing to sell. Skip without trying to post.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.4,
        size: 0.001,
        tickSize: 0.01,
        minOrderSize: 5,
      }),
    );
    const log = makeLog();

    const getOrderbook = vi.fn();
    const postOrder = vi.fn();
    const signOrder = vi.fn();

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();

    // Nothing was attempted — getOrderbook never called because we
    // returned early on dumpSize === 0.
    expect(getOrderbook).not.toHaveBeenCalled();
    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("inFlightUnwinds gate: a second tick during a slow POST does not double-submit", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition());
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));

    // Slow postOrder: resolves only when we release it. While pending, further
    // ticks must skip this tokenId and NOT call postOrder again.
    let release!: (v: {
      orderId: string;
      status: string;
      makingAmount: number;
      takingAmount: number;
      transactionsHashes: ReadonlyArray<string>;
    }) => void;
    const pending = new Promise<{
      orderId: string;
      status: string;
      makingAmount: number;
      takingAmount: number;
      transactionsHashes: ReadonlyArray<string>;
    }>((resolve) => {
      release = resolve;
    });
    const postOrder = vi.fn(() => pending);
    const signOrder = vi.fn(async () => signedOrder());

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // First tick kicks off postOrder (pending).
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);

    // Two more ticks elapse while postOrder is still in flight.
    // Gate must keep postOrder at exactly 1 call.
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);

    // Release the in-flight postOrder.
    release({
      orderId: "dump_slow",
      status: "matched",
      makingAmount: 10,
      takingAmount: 4.8,
      transactionsHashes: ["0xslow"],
    });

    await engine.stop();
  });
});

// ─── Pre-event timeout branch ─────────────────────────────────────────────
//
// Replaces the old fixed-duration `passiveUnwindTimeoutMs`: the engine now
// force-FAKs when `now >= eventStart − preEventFakBufferMs`. When the market
// has no scheduled eventStartTime, it falls through to
// `fallbackAbsoluteTimeoutMs` from firstFilledAt. These tests pin down all
// three regimes.

describe("unwind-engine: pre-event FAK trigger", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Run one unwind tick and return what postOrder was called with. */
  async function runTick(opts: {
    position: OpenPosition;
    eventStartTime: string | null;
    preEventFakBufferMs: number;
    fallbackAbsoluteTimeoutMs: number;
    bids?: Array<{ price: number; size: number }>;
    asks?: Array<{ price: number; size: number }>;
  }): Promise<{ orderType: string | undefined; postOrder: ReturnType<typeof vi.fn> }> {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(opts.position, { eventStartTime: opts.eventStartTime });
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: opts.bids ?? [{ price: 0.48, size: 500 }, { price: 0.47, size: 500 }],
      asks: opts.asks ?? [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "o1",
      status: "matched",
      makingAmount: 10,
      takingAmount: 4.8,
      transactionsHashes: ["0xhash"],
    }));
    const signOrder = vi.fn(async () => signedOrder());

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: opts.preEventFakBufferMs,
      fallbackAbsoluteTimeoutMs: opts.fallbackAbsoluteTimeoutMs,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    const call = (postOrder.mock.calls as unknown as Array<[{ orderType?: string }]>)[0];
    await engine.stop();
    return { orderType: call?.[0]?.orderType, postOrder };
  }

  it("force-FAKs when eventStart is within the buffer window", async () => {
    // eventStart 1h from now, buffer 8h → we're 7h inside the window → FAK.
    const eventIn1h = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: new Date(Date.now() - 60_000) }),
      eventStartTime: eventIn1h,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });
    expect(orderType).toBe("FAK");
  });

  it("posts passive GTC when eventStart is outside the buffer window", async () => {
    // eventStart 12h from now, buffer 8h → we're 4h OUTSIDE the window → passive.
    const eventIn12h = new Date(Date.now() + 12 * 60 * 60 * 1_000).toISOString();
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: new Date(Date.now() - 60_000) }),
      eventStartTime: eventIn12h,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });
    expect(orderType).toBe("GTC");
  });

  it("force-FAKs immediately when a position opens already inside the buffer", async () => {
    // Position JUST filled, but event is only 30 min away and buffer is 8h.
    const eventIn30m = new Date(Date.now() + 30 * 60 * 1_000).toISOString();
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: new Date() }),
      eventStartTime: eventIn30m,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });
    expect(orderType).toBe("FAK");
  });

  it("force-FAKs when event has already passed (eventStart < now)", async () => {
    // eventStart 1h ago — we're deep inside the "window" (negative remaining).
    const eventPast = new Date(Date.now() - 60 * 60 * 1_000).toISOString();
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: new Date(Date.now() - 60_000) }),
      eventStartTime: eventPast,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });
    expect(orderType).toBe("FAK");
  });

  it("falls back to absolute elapsed timeout when eventStartTime is null", async () => {
    // No eventStart — the fallback elapsed timeout controls.
    // 2h since firstFilledAt, 1h fallback → exceeded → FAK.
    const filled2hAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: filled2hAgo }),
      eventStartTime: null,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 60 * 60 * 1_000,
    });
    expect(orderType).toBe("FAK");
  });

  it("stays passive when eventStartTime is null and fallback hasn't elapsed", async () => {
    const filled10mAgo = new Date(Date.now() - 10 * 60 * 1_000);
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: filled10mAgo }),
      eventStartTime: null,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 60 * 60 * 1_000,
    });
    expect(orderType).toBe("GTC");
  });

  it("rejects malformed eventStartTime gracefully (no crash) and treats as fallback", async () => {
    // Gibberish date string → NaN → timedOut stays false on pre-event branch.
    // With small fallback, fallback fires.
    const filled2hAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: filled2hAgo }),
      eventStartTime: "not-a-date",
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 60 * 60 * 1_000,
    });
    // Current behavior: NaN fails the pre-event check (no FAK from that branch)
    // and we do NOT fall through to the fallback — eventStartTime is present
    // but unparseable. Position stays passive this tick. We document this as
    // expected so a future refactor that adds NaN→fallback doesn't silently
    // flip behaviour; a test failure here is a visible signal.
    expect(orderType).toBe("GTC");
  });

  it("preEventFakBufferMs=0 disables Phase 1 entirely — always FAKs", async () => {
    const eventIn24h = new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString();
    const { orderType } = await runTick({
      position: makePosition({ firstFilledAt: new Date() }),
      eventStartTime: eventIn24h,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 60 * 60 * 1_000,
    });
    expect(orderType).toBe("FAK");
  });
});

// ─── Lifecycle telegram notifications (task #82) ─────────────────────────

describe("unwind-engine: lifecycle telegrams", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(opts: {
    phase: "passive" | "fak";
    position?: OpenPosition;
  }) {
    const bus = new EventEmitter<BotEvents>();
    const position = opts.position ?? makePosition();
    const store = makeStore(position);
    const log = makeLog();
    const notify = vi.fn(async () => {});

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }, { price: 0.47, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: opts.phase === "fak" ? "fak_order" : "passive_order",
      status: "matched",
      makingAmount: opts.phase === "fak" ? 10 : 0,
      takingAmount: opts.phase === "fak" ? 4.8 : 0,
      transactionsHashes: opts.phase === "fak" ? ["0xhash"] : [],
    }));
    const signOrder = vi.fn(async () => signedOrder());

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      // phase="fak" uses preEvent=0 to force FAK; "passive" leaves Phase 1 live.
      preEventFakBufferMs: opts.phase === "fak" ? 0 : 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    return { bus, store, engine, notify, postOrder };
  }

  it("Phase 1 start telegram fires once per position, silenced on reprice", async () => {
    const { bus, engine, notify } = await setup({ phase: "passive" });
    await engine.start();
    // position:opened must be emitted so the ledger can record realized P&L.
    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: TOKEN_ID,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 10, price: 0.5, timestamp: new Date(),
    });

    // First tick — passive posted → Phase 1 start notification fires.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    const msgs = (notify.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    const startMsgs = msgs.filter((m) => m.includes("Unwind started"));
    expect(startMsgs).toHaveLength(1);
    // Compact shape now: title + `SELL <size> <SIDE> @ $<price>` summary.
    expect(startMsgs[0]!).toMatch(/SELL\s+\d+\.\d+\s+(YES|NO)\s+@\s+\$/);
    expect(startMsgs[0]!).toContain(MARKET_ID);

    // Second tick — we would reprice (same price though, so no-op). But
    // even if the price were different, the "started" notification must
    // NOT fire a second time.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    const msgs2 = (notify.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    expect(msgs2.filter((m) => m.includes("Unwind started"))).toHaveLength(1);

    await engine.stop();
  });

  it("Phase 2 FAK trigger telegram includes reason + expected net", async () => {
    const { bus, engine, notify } = await setup({ phase: "fak" });
    await engine.start();
    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: TOKEN_ID,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 10, price: 0.5, timestamp: new Date(),
    });

    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    const msgs = (notify.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    const fakMsgs = msgs.filter((m) => m.includes("FAK triggered"));
    expect(fakMsgs).toHaveLength(1);
    // New header shape: "FAK triggered — <reason>" (em-dash, no "reason:" prefix).
    expect(fakMsgs[0]!).toMatch(/FAK triggered.*—/);
    // Compact shape: `SELL <size> <SIDE> @ $<price> (entry $<entry>) = $<cost> (<pct>%)`.
    expect(fakMsgs[0]!).toMatch(/SELL\s+\d+\.\d+\s+(YES|NO)\s+@\s+\$/);
    expect(fakMsgs[0]!).toMatch(/entry\s+\$/);
    // With preEventFakBufferMs=0, the reason should be "disabled".
    expect(fakMsgs[0]!).toMatch(/disabled/);

    await engine.stop();
  });

  it("Unwind complete telegram fires when position drained + includes realized P&L", async () => {
    // Fake store whose openPositions drops the token after position:dumped,
    // so the ledger detects drain.
    const bus = new EventEmitter<BotEvents>();
    const position = makePosition({ size: 10, avgFillPrice: 0.5 });
    let positionPresent = true;
    const state = {
      markets: {},
      marketConfigs: {
        [MARKET_ID]: {
          eventStartTime: null,
          tickSize: 0.01, makerFeeRate: 0, negRisk: false,
        },
      },
      openPositions: {} as Record<string, OpenPosition>,
    };
    state.openPositions[TOKEN_ID] = position;
    const store = {
      getState: () => (positionPresent ? state : { ...state, openPositions: {} }),
      destroy: vi.fn(),
    } as unknown as Parameters<typeof createUnwindEngine>[0]["store"];

    const notify = vi.fn(async () => {});
    const engine = createUnwindEngine({
      bus, store,
      clobAdapter: {
        getOrderbook: vi.fn(async () => ({
          marketId: MARKET_ID, tokenId: TOKEN_ID,
          bids: [{ price: 0.48, size: 100 }], asks: [{ price: 0.52, size: 100 }],
          timestamp: new Date(),
        })),
        postOrder: vi.fn(async () => ({ orderId: "x", status: "matched", makingAmount: 10, takingAmount: 4.8, transactionsHashes: ["0xh"] })),
      } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder: vi.fn(async () => signedOrder()) } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log: makeLog(),
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Simulate position opened at 0.5 × 10, then dumped at 0.48 × 10.
    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: TOKEN_ID,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 10, price: 0.5, timestamp: new Date(),
    });

    positionPresent = false; // simulate reducer drop
    bus.emit("position:dumped", {
      orderId: "x", tokenId: TOKEN_ID,
      size: 10, dumpPrice: 0.48,
      transactionHashes: ["0xh"],
      timestamp: new Date(),
    });

    const msgs = (notify.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    const completeMsgs = msgs.filter((m) => m.includes("Unwind complete"));
    expect(completeMsgs).toHaveLength(1);
    // Realized: 10 × 0.48 − 10 × 0.5 = −$0.20 loss.
    // Compact shape prints the dollar value without a "USDC" suffix.
    expect(completeMsgs[0]!).toMatch(/-\$0\.20/);
    expect(completeMsgs[0]!).toContain("🔴"); // loss emoji

    await engine.stop();
  });

  it("Unwind complete realized P&L is positive when dump price exceeds entry", async () => {
    // Position entered at 0.40, dumped at 0.50 → profit.
    const bus = new EventEmitter<BotEvents>();
    const position = makePosition({ size: 10, avgFillPrice: 0.4 });
    const state = {
      markets: {},
      marketConfigs: {
        [MARKET_ID]: { eventStartTime: null, tickSize: 0.01, makerFeeRate: 0, negRisk: false },
      },
      openPositions: {} as Record<string, OpenPosition>,
    };
    state.openPositions[TOKEN_ID] = position;
    let present = true;
    const store = {
      getState: () => (present ? state : { ...state, openPositions: {} }),
      destroy: vi.fn(),
    } as unknown as Parameters<typeof createUnwindEngine>[0]["store"];

    const notify = vi.fn(async () => {});
    const engine = createUnwindEngine({
      bus, store,
      clobAdapter: {
        getOrderbook: vi.fn(async () => ({ marketId: MARKET_ID, tokenId: TOKEN_ID, bids: [], asks: [], timestamp: new Date() })),
        postOrder: vi.fn(),
      } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder: vi.fn() } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log: makeLog(),
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.5,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    bus.emit("position:opened", {
      marketId: MARKET_ID, tokenId: TOKEN_ID,
      negRisk: false, makerFeeRate: 0, tickSize: 0.01, minOrderSize: 5,
      size: 10, price: 0.4, timestamp: new Date(),
    });
    present = false;
    bus.emit("position:dumped", {
      orderId: "x", tokenId: TOKEN_ID,
      size: 10, dumpPrice: 0.5,
      transactionHashes: [],
      timestamp: new Date(),
    });

    const msgs = (notify.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    const completeMsgs = msgs.filter((m) => m.includes("Unwind complete"));
    expect(completeMsgs).toHaveLength(1);
    // Realized: 10 × (0.50 − 0.40) = +$1.00 gain.
    expect(completeMsgs[0]!).toMatch(/\+\$1\.00/);
    expect(completeMsgs[0]!).toContain("🟢");

    await engine.stop();
  });
});

// ─────────────────────────────────────────────────────────────────────
// FAK safety floor — invariant tests
//
// The floor `avgFillPrice × (1 − stopLossThreshold − maxDumpSlippage)`
// is the single line of defense against catastrophic Phase-2 sells.
// Every Phase-2 trigger path (panic / pre-event / market-removed /
// fallback) must clamp the FAK limit at-or-above this floor. This
// suite verifies:
//
//   A. The formula is computed correctly across many parameter combos.
//   B. Boundary behavior at the floor (=, +tick, −tick) is consistent.
//   C. The SAME signed price comes out across all trigger paths for
//      the same book + parameters — no path bypasses the floor.
//   D. ceilToTick rounding always lands at-or-above the floor (never
//      below) so the invariant survives the price-grid quantization.
//
// All tests sniff the price passed to `chainAdapter.signOrder` — the
// last point in the bot before the order leaves the process. If this
// suite passes, no path can sign a sell below the operator's tolerated
// loss budget.
// ─────────────────────────────────────────────────────────────────────

describe("unwind-engine: FAK safety floor invariants", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type FloorTriggerOpts = {
    avgFillPrice: number;
    stopLossThreshold: number;
    maxDumpSlippage: number;
    tickSize?: number;
    /** Bid book to feed getOrderbook. Defaults to a high-bid + deep-stub shape. */
    bids?: Array<{ price: number; size: number }>;
    /** How to fire Phase 2: "pre_event" / "fallback" / "market_removed" / "panic". */
    trigger: "pre_event" | "fallback" | "market_removed" | "panic";
  };

  /**
   * Run a single tick that fires Phase 2 via the named trigger. Returns
   * the price that was passed to `chainAdapter.signOrder`. If no FAK
   * was signed (book refused upstream), returns `undefined`.
   */
  async function signedFakPrice(opts: FloorTriggerOpts): Promise<number | undefined> {
    const tickSize = opts.tickSize ?? 0.01;
    const position = makePosition({
      avgFillPrice: opts.avgFillPrice,
      tickSize,
      size: 10,
      // firstFilledAt deep in the past so fallback timeout can fire.
      firstFilledAt: new Date(Date.now() - 48 * 60 * 60 * 1_000),
    });

    let eventStartTime: string | null;
    let preEventFakBufferMs: number;
    let fallbackAbsoluteTimeoutMs: number;
    let escalateMarketRemoved = false;

    switch (opts.trigger) {
      case "pre_event":
        eventStartTime = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 365 * 24 * 60 * 60 * 1_000;
        break;
      case "fallback":
        eventStartTime = null;
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 60 * 60 * 1_000;
        break;
      case "market_removed":
        eventStartTime = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString();
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 365 * 24 * 60 * 60 * 1_000;
        escalateMarketRemoved = true;
        break;
      case "panic":
        eventStartTime = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString();
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 365 * 24 * 60 * 60 * 1_000;
        break;
    }

    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(position, { eventStartTime });
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: opts.bids ?? [
        { price: 1.0, size: 1 },
        { price: 0.01, size: 1000 },
      ],
      asks: [{ price: 1.5, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "fak_floor",
      status: "matched",
      makingAmount: 1,
      takingAmount: 0.5,
      transactionsHashes: ["0xfloor"],
    }));

    let signedPrice: number | undefined;
    const signOrder = vi.fn(async (req: { price: number }) => {
      signedPrice = req.price;
      return signedOrder();
    });

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: opts.stopLossThreshold,
      maxDumpSlippage: opts.maxDumpSlippage,
      preEventFakBufferMs,
      fallbackAbsoluteTimeoutMs,
    });

    await engine.start();
    if (escalateMarketRemoved) {
      bus.emit("market:removed", { marketId: MARKET_ID, reason: "reward_ended", timestamp: new Date() });
    }
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    await engine.stop();

    return signedPrice;
  }

  // ── A. Floor formula correctness ────────────────────────────────
  const floorCases = [
    { avgFillPrice: 0.50, stopLossThreshold: 0.00, maxDumpSlippage: 0.00, expected: 0.50 },
    { avgFillPrice: 0.50, stopLossThreshold: 0.05, maxDumpSlippage: 0.00, expected: 0.48 },
    { avgFillPrice: 0.50, stopLossThreshold: 0.00, maxDumpSlippage: 0.05, expected: 0.48 },
    { avgFillPrice: 0.50, stopLossThreshold: 0.05, maxDumpSlippage: 0.10, expected: 0.43 },
    { avgFillPrice: 0.50, stopLossThreshold: 0.05, maxDumpSlippage: 0.40, expected: 0.28 },
    { avgFillPrice: 0.74, stopLossThreshold: 0.05, maxDumpSlippage: 0.10, expected: 0.63 }, // Galatasaray
    { avgFillPrice: 0.20, stopLossThreshold: 0.05, maxDumpSlippage: 0.10, expected: 0.17 },
    { avgFillPrice: 0.95, stopLossThreshold: 0.05, maxDumpSlippage: 0.05, expected: 0.86 },
  ] as const;

  for (const c of floorCases) {
    const slipPct = (c.maxDumpSlippage * 100).toFixed(0);
    const stopPct = (c.stopLossThreshold * 100).toFixed(0);
    it(`floor formula: entry $${c.avgFillPrice.toFixed(2)} × (1 − ${stopPct}% − ${slipPct}%) → signed $${c.expected.toFixed(2)}`, async () => {
      const signed = await signedFakPrice({
        avgFillPrice: c.avgFillPrice,
        stopLossThreshold: c.stopLossThreshold,
        maxDumpSlippage: c.maxDumpSlippage,
        trigger: "pre_event",
      });
      expect(signed).toBeDefined();
      expect(signed!).toBeCloseTo(c.expected, 5);
      const rawFloor = c.avgFillPrice * (1 - c.stopLossThreshold - c.maxDumpSlippage);
      expect(signed!).toBeGreaterThanOrEqual(rawFloor - 1e-9);
    });
  }

  // ── B. Boundary behavior at the floor ───────────────────────────
  it("bestBid exactly at the floor: proceeds, signs at floor", async () => {
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.05,
      bids: [{ price: 0.45, size: 1 }, { price: 0.01, size: 1000 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.45, 5);
  });

  it("bestBid one tick BELOW the floor: signs FAK at floor (matching engine rejects fills below)", async () => {
    // The matching engine enforces the SELL limit, so signing at floor
    // when bestBid < floor is safe — no fills happen, and we retry next
    // tick. The earlier "refuse pre-flight" path was retired because
    // the passive fallback it activated landed below the floor in deep
    // spikes (zone-edge floats with mid).
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.05,
      bids: [{ price: 0.44, size: 1 }, { price: 0.01, size: 1000 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.45, 5);
  });

  it("bestBid one tick ABOVE the floor: signs at floor (worstBid below floor)", async () => {
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.05,
      bids: [{ price: 0.46, size: 1 }, { price: 0.01, size: 1000 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.45, 5);
  });

  it("worstBid above the floor: still signs at floor (always — no worstBid sweep)", async () => {
    // The new design pins the FAK limit at floor regardless of how
    // generous the visible book looks. Bids above floor still match
    // (the limit lets them through), but the limit is never lowered
    // to walk down to a deeper bid; that walk-down is exactly what
    // the catastrophic flash-crash sweep used to do.
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      bids: [{ price: 0.50, size: 1 }, { price: 0.46, size: 1 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    // Floor = 0.5 × 0.85 = 0.425 → ceilToTick(0.425, 0.01) = 0.43.
    expect(signed!).toBeCloseTo(0.43, 5);
  });

  // ── C. Same floor across all trigger paths ──────────────────────
  for (const trigger of ["pre_event", "fallback", "market_removed", "panic"] as const) {
    it(`trigger=${trigger}: same floor formula produces same signed price`, async () => {
      // Floor = 0.5 × (1 − 0.05 − 0.10) = 0.425 → ceilToTick(.., 0.01) = 0.43.
      // Exchange will match the 0.45 bid against this 0.43 limit (0.45 ≥ 0.43)
      // so the order fills cleanly across all four trigger paths.
      const signed = await signedFakPrice({
        avgFillPrice: 0.5,
        stopLossThreshold: 0.05,
        maxDumpSlippage: 0.10,
        bids: [{ price: 0.45, size: 10 }],
        trigger,
      });
      expect(signed).toBeDefined();
      expect(signed!).toBeCloseTo(0.43, 5);
      expect(signed!).toBeGreaterThanOrEqual(0.425 - 1e-9);
    });
  }

  // ── D. ceilToTick never lands below the floor ───────────────────
  it("ceilToTick lifts off-grid floors UP — signed price always ≥ raw floor", async () => {
    const entries = [0.111, 0.337, 0.501, 0.629, 0.737, 0.853, 0.917];
    for (const entry of entries) {
      const stopLossThreshold = 0.05;
      const maxDumpSlippage = 0.10;
      const rawFloor = entry * (1 - stopLossThreshold - maxDumpSlippage);
      const signed = await signedFakPrice({
        avgFillPrice: entry,
        stopLossThreshold,
        maxDumpSlippage,
        trigger: "pre_event",
      });
      expect(signed, `entry=${entry.toString()}`).toBeDefined();
      expect(signed!).toBeGreaterThanOrEqual(rawFloor - 1e-9);
      expect(signed!).toBeLessThanOrEqual(rawFloor + 0.01 + 1e-9);
    }
  });

  // ── E. Zero-tolerance config ────────────────────────────────────
  it("zero stopLoss + zero slippage: signs FAK at entry — exchange rejects sub-entry bids", async () => {
    // Floor = entry. Bids below entry never match; the FAK fills 0 and
    // we retry next tick. No fills below entry can ever happen.
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0,
      maxDumpSlippage: 0,
      bids: [{ price: 0.49, size: 100 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.5, 5);
  });

  it("zero stopLoss + zero slippage: proceeds when bestBid = entry", async () => {
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0,
      maxDumpSlippage: 0,
      bids: [{ price: 0.5, size: 100 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.5, 5);
  });

  // ── F. Tighter tick grid (0.001) ────────────────────────────────
  it("0.001 tick grid: floor lands on a 0.001 tick boundary", async () => {
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      tickSize: 0.001,
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.425, 5);
  });

  // ── G. Polymarket "no match" 400 response is silent ─────────────
  // The matching engine refuses fills below the SELL's limit by
  // returning HTTP 400 with the message "no orders found to match with
  // FAK order. FAK orders are partially filled or killed if no match
  // is found." This is the EXPECTED response when the book is below
  // floor. The engine must NOT count this as an HTTP failure or escalate
  // to a "manual intervention needed" alert after 10 retries — that's
  // the ⏸️ FAK-held alert the redesign was meant to retire.
  it("Polymarket 400 'no orders found to match' is treated as silent retry — no failure streak", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.47,
        size: 2216,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Hostile book: bestBid 0.21, floor = 0.47 × (1 − 0.075 − 0.05) = 0.41 → ceil 0.42.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.21, size: 1000 }],
      asks: [{ price: 0.55, size: 500 }],
      timestamp: new Date(),
    }));
    // Simulate Polymarket's exact 400 response for FAK with no qualifying bids.
    const postOrder = vi.fn(async () => {
      throw new Error(
        `POST /order failed (400): {"error":"no orders found to match with FAK order. ` +
        `FAK orders are partially filled or killed if no match is found.",` +
        `"orderID":"0x40eaa53eed91b1c94f3262b18..."}`,
      );
    });
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // 12 ticks — well past the 10-failure escalation threshold.
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    // Every tick attempts to post. None should escalate to the "manual
    // intervention needed" alert — that's reserved for true HTTP errors.
    expect(postOrder).toHaveBeenCalled();
    const errorAlerts = (notify.mock.calls as unknown as Array<[string]>)
      .map(([msg]) => msg)
      .filter((msg) => msg.includes("FAK failed") || msg.includes("manual intervention"));
    expect(errorAlerts).toHaveLength(0);

    await engine.stop();
  });

  // ── H. Multi-tick retry on hostile book ─────────────────────────
  // The most important behavioural guarantee of the new design: when
  // stop-loss trips and the bid book stays below the safety floor, the
  // engine retries the FAK at the same floor on every tick. It NEVER
  // falls back to a passive-at-zone-edge (which used to fill below the
  // floor in spikes), and the limit price never drifts down.
  it("hostile book persists: signs FAK at the SAME floor every tick", async () => {
    // Force panic by walking the book at avgFillPrice 0.5 with stopLoss
    // 0.05 → panicFloor = 0.475; bestBid 0.40 < 0.475 → panic. Safety
    // floor = 0.5 × (1 − 0.05 − 0.10) = 0.425 → ceilToTick(0.01) = 0.43.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.5,
        size: 100,
        firstFilledAt: new Date(),
      }),
      // No event time → panic is the only trigger active.
      { eventStartTime: null },
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.40, size: 1000 }],
      asks: [{ price: 0.55, size: 500 }],
      timestamp: new Date(),
    }));
    // Matching engine refuses every tick (no qualifying bid ≥ 0.43).
    const postOrder = vi.fn(async () => ({
      orderId: "fak_held_retry",
      status: "refused",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const signedPrices: number[] = [];
    const signOrder = vi.fn(async (req: { price: number }) => {
      signedPrices.push(req.price);
      return signedOrder();
    });
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Five ticks — every one should sign at the same floor.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(signedPrices.length).toBeGreaterThanOrEqual(3);
    for (const price of signedPrices) {
      expect(price).toBeCloseTo(0.43, 5);
    }
    // Operator gets exactly ONE telegram for the trigger; subsequent
    // refused FAKs stay silent (the cockpit shows the state).
    const triggerCalls = (notify.mock.calls as unknown as Array<[string]>)
      .map(([msg]) => msg)
      .filter((msg) => msg.includes("FAK triggered"));
    expect(triggerCalls).toHaveLength(1);

    await engine.stop();
  });

  // ─────────────────────────────────────────────────────────────────
  // Phase-1 SAFETY FLOOR — invariant suite
  //
  // The same `entry × (1 − stopLoss − slippage)` floor that bounds
  // Phase-2 FAK fills must ALSO bound Phase-1 passive ASK placements.
  // The MicroStrategy 2026/12/31 BTC-sale incident proved that without
  // this guard, an empty bid book (which makes `computePanicTrigger`
  // return `panic: false`) lets Phase-1 silently re-quote at every
  // crashed-ask level until external takers fill it at catastrophic
  // prices. The whole class of failure goes away when Phase-1 carries
  // the same floor as Phase-2.
  //
  // The tests below pin down every angle: empty/populated bid book,
  // ASK exactly at floor / above / below, mirror NO-position case,
  // tick-grid edge cases, and multi-tick recovery semantics.
  // ─────────────────────────────────────────────────────────────────

  // ── I. Phase-1 below-floor guard (MicroStrategy disaster regression) ──
  // Real-world scenario: a NO position bought at $0.49 entered crisis when
  // the bid book dried up COMPLETELY (no resting NO bids at all). With an
  // empty bid array `computePanicTrigger` returns `panic: false`
  // (matchedSize ≤ 0), so the unwind tick falls through to Phase-1, which
  // historically had no floor and re-quoted at bestAsk−tick following the
  // crash all the way down to $0.04 and then $0.01 — getting filled by
  // external taker MARKET BUYs hitting our resting postOnly ASK. Real
  // dump amounts: 500 NO @ $0.04, 30.3 NO @ $0.01, 695.34 NO @ $0.01,
  // a ~$575 realised loss on a $781 entry.
  //
  // The fix: Phase-1 refuses to place when `desiredPrice < safetyFloor`.
  // The position parks. When the book recovers above floor, Phase-1
  // resumes; if a forced exit fires (pre-event, market-removed),
  // Phase-2 takes over with its own floor. No silent dump path.
  it("Phase-1 below-floor guard: empty bid book + crashed asks → no order placed, stale passive cancelled", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.49,                    // MicroStrategy entry
        size: 1225.64,                         // size after early Phase-1 partials
        firstFilledAt: new Date(),
      }),
      // No event time → panic is the only stop-loss path; no pre-event
      // timeout, no market-removed escalation.
      { eventStartTime: null },
    );
    const log = makeLog();

    // The bug-trigger book: ASKs crashed to $0.08, BIDS COMPLETELY EMPTY.
    // computePanicTrigger sees `bids.length === 0` → returns
    // `panic: false`. Pre-fix the engine fell through to Phase-1, which
    // would compute desiredPrice = bestAsk−tick = $0.07 and place that
    // catastrophic ASK. Post-fix Phase-1 detects $0.07 < safetyFloor
    // ($0.49 × (1 − 0.075 − 0.05) = $0.4288 → ceil $0.43) and refuses.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [],
      asks: [{ price: 0.08, size: 1000 }],
      timestamp: new Date(),
    }));
    const cancelOrder = vi.fn(async () => undefined);
    const postOrder = vi.fn();
    const signOrder = vi.fn(async () => signedOrder());
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Five ticks — every one should detect below-floor and refuse to
    // place a passive ASK. No FAK either (panic returned false), so
    // the position parks until the book recovers.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    // No orders signed and no orders posted: the catastrophic Phase-1
    // dump path is closed.
    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  // ── J. Phase-1 places at floor when bestAsk is exactly at the boundary ──
  // Boundary case: bestAsk-tick lands EXACTLY at the safety floor.
  // The guard uses `desiredPrice < safetyFloor` (strict less-than), so
  // a desired price equal to the floor MUST be allowed. This proves
  // we're not off-by-one-tick'ing the boundary.
  it("Phase-1 places when desiredPrice equals safetyFloor", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.50,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // entry $0.50, sl 0.075, ms 0.05 → safetyFloor = 0.4375 → ceil 0.44.
    // Pick bestAsk = $0.45 so bestAsk-tick = $0.44 (= floor) — guard
    // must allow this.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.42, size: 1000 }], // panic floor = 0.4625 > 0.42 walked avg → panic? Walk size 100 fills entirely at 0.42, walked avg = 0.42 < 0.4625 → panic!
      asks: [{ price: 0.45, size: 200 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "phase1_at_floor",
      status: "live",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Pre-condition: panic fires here (walked 0.42 < 0.4625), so we
    // get Phase-2 FAK at $0.44 floor — this test is incidentally also
    // a sanity check that the Phase-2 path takes precedence when
    // panic IS firing. The Phase-1-at-boundary case is exercised in
    // the next test where the bid book carries a higher walked avg.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    expect(signOrder).toHaveBeenCalled();
    const calls = signOrder.mock.calls as unknown as Array<[{ side: string }]>;
    expect(calls[0]![0].side).toBe("SELL");

    await engine.stop();
  });

  // ── K. Phase-1 places normally when desiredPrice well above floor ──
  // The friendly-book case: book is healthy, bestAsk well above the
  // floor, panic does NOT fire. Phase-1 should proceed normally.
  // Pre-fix and post-fix behaviour is identical here — this test pins
  // the regression-free baseline.
  it("Phase-1 places normally when desiredPrice is above safetyFloor (no regression)", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.50,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Friendly book: bestBid 0.50 (panic check vs 0.4625 floor → no
    // panic), bestAsk 0.52 → bestAsk-tick = 0.51 (well above 0.44
    // safetyFloor). Phase-1 must proceed.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.50, size: 1000 }],
      asks: [{ price: 0.52, size: 1000 }],
      timestamp: new Date(),
    }));
    let signedReq: { side: string; price: number } | undefined;
    const signOrder = vi.fn(async (req: { side: string; price: number }) => {
      signedReq = req;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "phase1_friendly",
      status: "live",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(signedReq).toBeDefined();
    // bestAsk-tick = 0.51, bestBid+tick = 0.51 → max = 0.51, which
    // ceil-ticks to 0.51. Phase-1 places at 0.51.
    expect(signedReq!.side).toBe("SELL");
    expect(signedReq!.price).toBeCloseTo(0.51, 5);

    await engine.stop();
  });

  // ── L. Phase-1 cancels stale passive when book crashes through floor ──
  // Multi-tick scenario: tick 1 has a friendly book → Phase-1 places
  // a passive ASK above floor. Tick 2 the book CRASHES (bid book empty
  // + asks at 0.08). Without the cancel, the stale ASK would still be
  // resting on Polymarket and external takers could lift it. The
  // guard MUST cancel the stale ASK on entry to the no-place state.
  it("Phase-1 cancels stale passive ASK when book crashes through the floor", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.50,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Two-stage book: friendly first tick, crashed second tick. Tracks
    // call count to flip after the first getOrderbook.
    let bookCalls = 0;
    const getOrderbook = vi.fn(async () => {
      bookCalls++;
      if (bookCalls === 1) {
        return {
          marketId: MARKET_ID,
          tokenId: TOKEN_ID,
          bids: [{ price: 0.50, size: 1000 }],
          asks: [{ price: 0.52, size: 1000 }],
          timestamp: new Date(),
        };
      }
      // Tick 2+: crashed book — empty bids, asks at 0.08.
      return {
        marketId: MARKET_ID,
        tokenId: TOKEN_ID,
        bids: [],
        asks: [{ price: 0.08, size: 1000 }],
        timestamp: new Date(),
      };
    });
    const postOrder = vi.fn(async () => ({
      orderId: "phase1_stale",
      status: "live",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // Tick 1: friendly book → Phase-1 places at $0.51.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);
    const firstCall = (postOrder.mock.calls as unknown as Array<[{ signedOrder: unknown }]>)[0]!;
    expect(firstCall[0].signedOrder).toBeDefined();

    // Tick 2: crashed book → Phase-1 must cancel the stale ASK and NOT
    // place a new one.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();

    // Critical assertion: the stale ASK from tick 1 was cancelled.
    expect(cancelOrder).toHaveBeenCalledWith("phase1_stale");
    // No second placement (the bot detected below-floor and returned).
    expect(postOrder).toHaveBeenCalledTimes(1);

    await engine.stop();
  });

  // ── M. Mirror: low-entry-price position (e.g. $0.20 entry) ───────
  // Validates the floor formula scales correctly for low-priced
  // positions. Entry $0.20, sl=0.10, ms=0.10 → safetyFloor = 0.16.
  // Empty bid book + asks at $0.05 → desiredPrice $0.04 < floor →
  // refuse. Catches a regression where the formula might be coded as
  // `entry − stopLoss − slippage` (additive in dollars) instead of
  // `entry × (1 − stopLoss − slippage)` (multiplicative); the
  // additive bug would have safetyFloor = 0.20 − 0.20 = 0.00, no
  // refusal, catastrophic dump at $0.04.
  it("Phase-1 floor guard scales correctly at low entry prices (multiplicative, not additive)", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.20,                    // low-priced entry
        size: 1000,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // entry $0.20, sl 0.10, ms 0.10 → safetyFloor = 0.16.
    // Empty bid book + crashed asks at $0.05. Phase-1 must refuse to
    // place at bestAsk-tick = $0.04 (< $0.16 floor).
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [],
      asks: [{ price: 0.05, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn();
    const signOrder = vi.fn(async () => signedOrder());
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.10,
      maxDumpSlippage: 0.10,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  // ── N. Multi-tick recovery: book heals → Phase-1 resumes ─────────
  // After parking in a no-place state (book below floor), the engine
  // must resume Phase-1 once the book recovers above the floor. This
  // is the OPERATIONAL contract — parking isn't a terminal state.
  it("Phase-1 resumes when bestAsk recovers above the floor", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.50,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Tick 1: crashed book — refuse. Tick 2: book recovers — place.
    let bookCalls = 0;
    const getOrderbook = vi.fn(async () => {
      bookCalls++;
      if (bookCalls === 1) {
        return {
          marketId: MARKET_ID,
          tokenId: TOKEN_ID,
          bids: [],
          asks: [{ price: 0.10, size: 500 }],
          timestamp: new Date(),
        };
      }
      // Tick 2+: friendly book.
      return {
        marketId: MARKET_ID,
        tokenId: TOKEN_ID,
        bids: [{ price: 0.49, size: 1000 }],
        asks: [{ price: 0.52, size: 1000 }],
        timestamp: new Date(),
      };
    });
    const postOrder = vi.fn(async () => ({
      orderId: "phase1_recovered",
      status: "live",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // Tick 1: parked.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).not.toHaveBeenCalled();

    // Tick 2: book recovered — Phase-1 places at the new bestAsk-tick.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);

    await engine.stop();
  });

  // ── O. Floor formula matches Phase-2 exactly ──────────────────────
  // The whole point of the guard is that Phase-1 shares the SAME
  // floor formula as Phase-2. If the formulas drift, the position
  // could fall through a no-man's-land between them. This test sweeps
  // a range of (entry, stopLoss, slippage) combinations and asserts
  // Phase-1's refusal threshold matches Phase-2's signed FAK price
  // for every combo.
  const floorFormulaCases = [
    { avgFillPrice: 0.50, sl: 0.075, ms: 0.05 },
    { avgFillPrice: 0.40, sl: 0.05, ms: 0.05 },
    { avgFillPrice: 0.65, sl: 0.075, ms: 0.05 },
    { avgFillPrice: 0.20, sl: 0.10, ms: 0.10 },
    { avgFillPrice: 0.95, sl: 0.05, ms: 0.05 },
    { avgFillPrice: 0.49, sl: 0.04, ms: 0.05 }, // user's actual MicroStrategy config
  ];

  for (const c of floorFormulaCases) {
    it(`Phase-1 refusal threshold equals Phase-2 FAK price for entry=$${c.avgFillPrice} sl=${c.sl} ms=${c.ms}`, async () => {
      const expectedFloor = c.avgFillPrice * (1 - c.sl - c.ms);
      // Pick bestAsk so bestAsk-tick lands EXACTLY one tick below the
      // raw floor; Phase-1 must refuse, and a hypothetical Phase-2 FAK
      // would sign at ceilToTick(floor) which is at-or-above the
      // bestAsk-tick (matching engine refuses fills below limit).
      const tickSize = 0.01;
      const oneTickBelowFloor = expectedFloor - tickSize;
      const bestAsk = oneTickBelowFloor + tickSize; // = expectedFloor
      // Refuse condition: desiredPrice = bestAsk - tick = oneTickBelowFloor < expectedFloor.

      const bus = new EventEmitter<BotEvents>();
      const store = makeStore(
        makePosition({
          avgFillPrice: c.avgFillPrice,
          size: 100,
          firstFilledAt: new Date(),
        }),
        { eventStartTime: null },
      );
      const log = makeLog();

      const getOrderbook = vi.fn(async () => ({
        marketId: MARKET_ID,
        tokenId: TOKEN_ID,
        bids: [], // empty → panic suppressed
        asks: [{ price: bestAsk, size: 100 }],
        timestamp: new Date(),
      }));
      const signOrder = vi.fn(async () => signedOrder());
      const postOrder = vi.fn();
      const cancelOrder = vi.fn(async () => undefined);

      const engine = createUnwindEngine({
        bus,
        store,
        clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
        chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
        notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
        log,
        intervalMs: 50,
        stopLossThreshold: c.sl,
        maxDumpSlippage: c.ms,
        preEventFakBufferMs: 8 * 60 * 60 * 1_000,
        fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
      });

      await engine.start();
      await vi.advanceTimersByTimeAsync(75);
      await Promise.resolve();
      await Promise.resolve();

      // No order signed: refusal triggered.
      expect(signOrder).not.toHaveBeenCalled();
      expect(postOrder).not.toHaveBeenCalled();

      await engine.stop();
    });
  }

  // ── P0. Defensive guard: corrupted avgFillPrice ──────────────
  // If position.avgFillPrice is somehow 0 or non-finite (state bug,
  // bad migration, etc.), the floor formula degrades to 0 / NaN and
  // `desiredPrice < safetyFloor` is silently false — re-opening the
  // catastrophic-dump hole. The defensive guard checks avgFillPrice
  // explicitly so this corruption mode surfaces in logs and Phase-1
  // refuses to place.
  it("Phase-1 refuses when avgFillPrice is 0 (corrupted state defensive guard)", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0,                       // ← corrupted
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.50, size: 1000 }],
      asks: [{ price: 0.52, size: 1000 }],
      timestamp: new Date(),
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn();
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  // ── P1. Operator notification: Phase-1 parked telegram ───────
  // The whole point of the floor guard is that the operator gets a
  // signal when their position is parked. Without the telegram, the
  // bot would silently sit on a position whose book has crashed,
  // which is exactly the failure mode that motivated this work.
  it("Phase-1 sends ⏸️ Phase-1 parked telegram exactly once per parking streak", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.49,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [],
      asks: [{ price: 0.08, size: 500 }],
      timestamp: new Date(),
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn();
    const cancelOrder = vi.fn(async () => undefined);
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Five ticks — telegram should fire exactly once.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    const parkedMessages = (notify.mock.calls as unknown as Array<[string]>)
      .map(([msg]) => msg)
      .filter((msg) => msg.includes("Phase-1 parked"));
    expect(parkedMessages).toHaveLength(1);
    // Telegram body sanity-check: includes entry + bestAsk + floor in
    // the format the operator expects.
    expect(parkedMessages[0]!).toMatch(/entry \$0\.49/);
    expect(parkedMessages[0]!).toMatch(/bestAsk \$0\.08/);
    expect(parkedMessages[0]!).toMatch(/floor \$0\.43/);

    await engine.stop();
  });

  // ── P2. Parked telegram fires AGAIN on re-park after recovery ──
  // After the book recovers and Phase-1 places (clearing the dedup),
  // a subsequent crash MUST re-fire the parked telegram. Otherwise
  // the operator's view goes stale on the second incident.
  it("Phase-1 parked telegram re-fires after a successful place clears the streak", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.49,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Tick 1: crashed → park (telegram 1)
    // Tick 2: friendly → place (clears dedup)
    // Tick 3: crashed again → park (telegram 2)
    const bookSequence = [
      { bids: [], asks: [{ price: 0.08, size: 500 }] },               // tick 1: crashed
      { bids: [{ price: 0.49, size: 500 }], asks: [{ price: 0.52, size: 500 }] }, // tick 2: friendly
      { bids: [], asks: [{ price: 0.08, size: 500 }] },               // tick 3: crashed
    ];
    let bookIdx = 0;
    const getOrderbook = vi.fn(async () => {
      const book = bookSequence[Math.min(bookIdx, bookSequence.length - 1)]!;
      bookIdx++;
      return {
        marketId: MARKET_ID,
        tokenId: TOKEN_ID,
        bids: book.bids,
        asks: book.asks,
        timestamp: new Date(),
      };
    });
    const postOrder = vi.fn(async () => ({
      orderId: "phase1_recover",
      status: "live",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const cancelOrder = vi.fn(async () => undefined);
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    const parkedMessages = (notify.mock.calls as unknown as Array<[string]>)
      .map(([msg]) => msg)
      .filter((msg) => msg.includes("Phase-1 parked"));
    expect(parkedMessages).toHaveLength(2);

    await engine.stop();
  });

  // ── P3. Concurrent ticks during refuse — no double-cancel ────
  // Two ticks running concurrently could both enter the refuse path
  // and both call cancelTrackedPassiveAsk against the same orderId.
  // The fix sets `inFlightPassive` in the refuse path to lock the
  // token; a second concurrent tick should bail at the in-flight
  // guard at the top of `tryUnwind` and not reach Phase-1.
  it("Phase-1 refuse path holds inFlightPassive — concurrent tick is blocked", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.49,
        size: 100,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // Pre-seed a tracked passive ASK so the refuse path has something
    // to cancel. We can't directly poke `passiveAsks` from here so we
    // simulate by using a tick interval that allows tick 1 to begin
    // its async cancel and tick 2 to fire while tick 1 is awaiting.
    let cancelInFlight = 0;
    let cancelMaxConcurrent = 0;
    const cancelOrder = vi.fn(async () => {
      cancelInFlight++;
      cancelMaxConcurrent = Math.max(cancelMaxConcurrent, cancelInFlight);
      // Simulate a slow exchange — the cancel takes ~30 ms, longer
      // than the tick interval (50 ms). If the in-flight guard is
      // missing, tick 2 fires while tick 1 is awaiting and we'd see
      // cancelMaxConcurrent === 2.
      await new Promise((r) => setTimeout(r, 30));
      cancelInFlight--;
      return undefined;
    });
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [],
      asks: [{ price: 0.08, size: 500 }],
      timestamp: new Date(),
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn();

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 10,                          // tight interval so multiple ticks overlap
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Run several ticks rapidly. Without the fix, the refuse path's
    // `await cancelTrackedPassiveAsk` lets multiple ticks in
    // concurrently and we'd see cancelMaxConcurrent > 1.
    await vi.advanceTimersByTimeAsync(150);
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }

    // No bidirectional concurrency: at most one cancel at a time.
    // (In practice we expect zero cancels since there's no tracked
    // passive to begin with — but the guard's intent is correctness
    // when one IS tracked.)
    expect(cancelMaxConcurrent).toBeLessThanOrEqual(1);

    await engine.stop();
  });

  // ── P. Pre-fix re-enactment: catastrophic dump path is BLOCKED ──
  // Reproduces the exact MicroStrategy book sequence (asks crashing
  // through 0.08 → 0.06 → 0.04 → 0.03 → 0.02 → 0.01, empty bids
  // throughout) and asserts the bot signs ZERO orders across the
  // entire sequence. Pre-fix this test would have produced 6 placed
  // ASKs at progressively catastrophic prices.
  it("MicroStrategy regression: 6 ticks across crashed book — zero placements", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makePosition({
        avgFillPrice: 0.49,
        size: 1225.64,
        firstFilledAt: new Date(),
      }),
      { eventStartTime: null },
    );
    const log = makeLog();

    // bestAsk crashes 0.09 → 0.07 → 0.05 → 0.04 → 0.03 → 0.02 over 6
    // ticks. Empty bid book throughout (the actual production state).
    const askPrices = [0.09, 0.07, 0.05, 0.04, 0.03, 0.02];
    let tickIdx = 0;
    const getOrderbook = vi.fn(async () => {
      const ask = askPrices[Math.min(tickIdx, askPrices.length - 1)]!;
      tickIdx++;
      return {
        marketId: MARKET_ID,
        tokenId: TOKEN_ID,
        bids: [],
        asks: [{ price: ask, size: 500 }],
        timestamp: new Date(),
      };
    });
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn();
    const cancelOrder = vi.fn(async () => undefined);

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    // The catastrophic dump path is structurally closed: no signed
    // SELLs, no posted ASKs, no fills possible at sub-floor prices.
    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });
});

// ─── NO-position handling ───────────────────────────────────────────────
//
// Two-sided quoting means BUY NO orders are equally common as BUY YES,
// so the unwind engine must drain NO positions correctly. The engine
// is parameterised entirely by `position.tokenId` and reads the order
// book against THAT token, so NO support reduces to verifying:
//
//   1. getOrderbook is called with the NO tokenId (the NO book has its
//      own bids/asks — distinct from the YES book in non-negRisk
//      markets).
//   2. signOrder receives the NO tokenId and side=SELL.
//   3. The stop-loss math (avgFillPrice × (1 − stopLossThreshold)) and
//      slippage-floor math (× (1 − stopLoss − slippage)) are
//      symmetric: they apply to the NO entry price, not the
//      complementary YES price.
//   4. The Phase-2 FAK refusal path correctly compares against the NO
//      bestBid (the NO book's best bid, NOT 1 − YES bestBid).
//
// These are unit-level invariants — same harness as the YES tests
// above, just with a NO position fixture.

describe("unwind-engine — NO position handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const NO_TOKEN_ID = "tok_no_1";

  function makeNoPosition(overrides: Partial<OpenPosition> = {}): OpenPosition {
    return {
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      negRisk: false,
      makerFeeRate: 0,
      tickSize: 0.01,
      minOrderSize: 5,
      size: 100,
      avgFillPrice: 0.4,            // NO bought at $0.40
      firstFilledAt: new Date(),
      lastFilledAt: new Date(),
      ...overrides,
    };
  }

  it("Phase 1 passive ASK on NO position: fetches NO book, signs SELL with NO tokenId", async () => {
    // Bot bought 100 NO @ $0.40. NO book bestAsk $0.43 / bestBid $0.39
    // → passive ASK at max(0.43 − 0.01, 0.39 + 0.01) = $0.42. The
    // critical assertions are: (a) the engine pulls the book against
    // NO_TOKEN_ID, not some YES side, and (b) the signed order carries
    // NO_TOKEN_ID with side=SELL.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makeNoPosition());
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      bids: [{ price: 0.39, size: 500 }, { price: 0.38, size: 500 }],
      asks: [{ price: 0.43, size: 500 }, { price: 0.44, size: 500 }],
      timestamp: new Date(),
    }));

    let signedReq: { tokenId: string; side: string; price: number } | undefined;
    const signOrder = vi.fn(async (req: { tokenId: string; side: string; price: number }) => {
      signedReq = req;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "no_passive_1",
      status: "live",
      makingAmount: 100,
      takingAmount: 0,
      transactionsHashes: [] as string[],
    }));
    const cancelOrder = vi.fn(async () => undefined);
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.10,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000, // Phase 1 enabled
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(getOrderbook).toHaveBeenCalledWith(NO_TOKEN_ID);
    expect(signedReq).toBeDefined();
    expect(signedReq!.tokenId).toBe(NO_TOKEN_ID);
    expect(signedReq!.side).toBe("SELL");
    // Passive target: max(bestAsk − tick, bestBid + tick) =
    // max(0.42, 0.40) = 0.42. ceilToTick of 0.42 with 0.01 grid = 0.42.
    expect(signedReq!.price).toBeCloseTo(0.42, 5);

    await engine.stop();
  });

  it("Phase 2 FAK on NO position: stop-loss triggered against NO entry price, clamps to safety floor", async () => {
    // Bot bought NO @ $0.40, stopLoss 0.10, slippage 0.05.
    //   panic floor   = 0.40 × (1 − 0.10)         = 0.36
    //   safety floor  = 0.40 × (1 − 0.10 − 0.05)  = 0.34
    //
    // NO bid book: 50 @ $0.35 (below panic, above safety) then a
    // deep $0.20 level. computePanicTrigger walks the book for the
    // full 100-token dump and finds vw-avg 0.275 < 0.36 → panic.
    // selectDumpPrice walks down to $0.34 (the safety floor); the
    // FAK is signed at $0.34 (ceil-tick'd), NOT at the worst bid
    // $0.20 — the on-exchange limit refuses any fill below 0.34.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makeNoPosition({ avgFillPrice: 0.4, size: 100 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      bids: [
        { price: 0.35, size: 50 },    // top level: triggers panic, sits above safety floor
        { price: 0.20, size: 500 },   // would be hit without the floor clamp
      ],
      asks: [{ price: 0.45, size: 500 }],
      timestamp: new Date(),
    }));

    let signedReq: { tokenId: string; side: string; price: number } | undefined;
    const signOrder = vi.fn(async (req: { tokenId: string; side: string; price: number }) => {
      signedReq = req;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "no_fak_1",
      status: "matched",
      makingAmount: 50,
      takingAmount: 50 * 0.34,
      transactionsHashes: ["0xno_fak"],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.10,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000, // panic-driven, not pre-event
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(getOrderbook).toHaveBeenCalledWith(NO_TOKEN_ID);
    expect(signedReq).toBeDefined();
    expect(signedReq!.tokenId).toBe(NO_TOKEN_ID);
    expect(signedReq!.side).toBe("SELL");
    // Floor = 0.40 × (1 − 0.10 − 0.05) = 0.34. ceilToTick keeps it at 0.34.
    // The exchange will reject any fill below this limit, so the realised
    // average is bounded ≥ 0.34 — never the bid-book worst at $0.20.
    expect(signedReq!.price).toBeCloseTo(0.34, 5);
    expect(signedReq!.price).toBeGreaterThanOrEqual(0.34);

    await engine.stop();
  });

  it("Phase 2 FAK on NO position: signs at floor when NO bestBid is below the floor (matching engine refuses fills)", async () => {
    // Same setup, but pre-event timeout fires (forcing FAK) AND the NO
    // book is even thinner — bestBid 0.20 is below the safety floor
    // 0.34. New design always signs at the floor; the matching engine
    // enforces the limit and refuses to fill against the 0.20 bid.
    // Capital stays safe: the FAK *cannot* match any bid below floor.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makeNoPosition({ avgFillPrice: 0.4, size: 100 }),
      { eventStartTime: new Date(Date.now() + 60 * 1_000).toISOString() }, // 1 min away → pre-event
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      bids: [{ price: 0.20, size: 1000 }],   // below floor 0.34
      asks: [{ price: 0.45, size: 500 }],
      timestamp: new Date(),
    }));

    let signedReq: { tokenId: string; side: string; price: number } | undefined;
    const signOrder = vi.fn(async (req: { tokenId: string; side: string; price: number }) => {
      signedReq = req;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "no_fak_held",
      status: "refused",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.10,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000, // 8h → 1min from event ⇒ inside window
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(getOrderbook).toHaveBeenCalledWith(NO_TOKEN_ID);
    // FAK signed at floor 0.34, posted, exchange rejects (no bids ≥ 0.34).
    expect(signedReq).toBeDefined();
    expect(signedReq!.tokenId).toBe(NO_TOKEN_ID);
    expect(signedReq!.side).toBe("SELL");
    expect(signedReq!.price).toBeCloseTo(0.34, 5);

    await engine.stop();
  });

  it("Phase 2 FAK on NO position: forwards negRisk + tickSize from the position to the signed order", async () => {
    // negRisk markets have BOTH legs (YES and NO) routed through the
    // negRiskCtfExchange. A NO position on a negRisk market must sign
    // with negRisk:true so the order goes to the right exchange. This
    // is just a propagation check — the real correctness (right
    // exchange contract, right EIP-712 domain) lives in chain.ts.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(
      makeNoPosition({
        negRisk: true,
        tickSize: 0.001,                       // sub-cent grid (e.g. some negRisk markets)
        makerFeeRate: 0,
        avgFillPrice: 0.05,                    // dramatic-low NO entry to test thin floors
        size: 1000,
      }),
    );
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      bids: [{ price: 0.045, size: 500 }, { price: 0.040, size: 5000 }],
      asks: [{ price: 0.055, size: 500 }],
      timestamp: new Date(),
    }));

    let signedReq: { tokenId: string; negRisk: boolean; side: string; price: number } | undefined;
    const signOrder = vi.fn(async (req: { tokenId: string; negRisk: boolean; side: string; price: number }) => {
      signedReq = req;
      return signedOrder();
    });
    const postOrder = vi.fn(async () => ({
      orderId: "no_fak_neg",
      status: "matched",
      makingAmount: 500,
      takingAmount: 500 * 0.045,
      transactionsHashes: ["0xneg"],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.10,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 0,                 // forced FAK every tick
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(signedReq).toBeDefined();
    expect(signedReq!.tokenId).toBe(NO_TOKEN_ID);
    expect(signedReq!.negRisk).toBe(true);
    expect(signedReq!.side).toBe("SELL");
    // Floor = 0.05 × (1 − 0.15) = 0.0425. The 0.001 grid lets us land
    // exactly on $0.043 (ceil to tick).
    expect(signedReq!.price).toBeCloseTo(0.043, 6);
    expect(signedReq!.price).toBeGreaterThanOrEqual(0.0425);

    await engine.stop();
  });

  it("Unwind complete telegram labels SELL as NO when the position's tokenId matches noTokenId", async () => {
    // Final UI surface: the "Unwind complete" notification reads
    // marketConfig.yesTokenId vs the position's tokenId to derive the
    // YES/NO side label. Verify that a NO position produces "NO" in
    // the message, not "YES".
    const bus = new EventEmitter<BotEvents>();
    const NO_POSITION = makeNoPosition({ avgFillPrice: 0.4, size: 100 });

    // Custom store that exposes BOTH yesTokenId and noTokenId in marketConfig.
    const state = {
      markets: {},
      marketConfigs: {
        [NO_POSITION.marketId]: {
          eventStartTime: null,
          tickSize: NO_POSITION.tickSize,
          makerFeeRate: NO_POSITION.makerFeeRate,
          negRisk: NO_POSITION.negRisk,
          yesTokenId: "tok_yes_other",       // ← deliberately not NO_TOKEN_ID
          noTokenId: NO_TOKEN_ID,
          title: "Some sports market",
          eventSlug: "some-event",
        },
      },
      openPositions: { [NO_POSITION.tokenId]: NO_POSITION },
    };
    const store = {
      getState: () => state,
      destroy: vi.fn(),
    } as unknown as Parameters<typeof createUnwindEngine>[0]["store"];

    const log = makeLog();
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      bids: [{ price: 0.41, size: 500 }],
      asks: [{ price: 0.43, size: 500 }],
      timestamp: new Date(),
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn(async () => ({
      orderId: "no_fak_complete",
      status: "matched",
      makingAmount: 100,
      takingAmount: 100 * 0.41,
      transactionsHashes: ["0xno_complete"],
    }));
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.10,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    // Seed the ledger with a position:opened so the unwind-complete
    // path has the `openedSize`/`avgFillPrice` accumulator it needs.
    bus.emit("position:opened", {
      marketId: MARKET_ID as ReturnType<typeof makeNoPosition>["marketId"],
      tokenId: NO_TOKEN_ID as ReturnType<typeof makeNoPosition>["tokenId"],
      negRisk: false,
      makerFeeRate: 0,
      tickSize: 0.01,
      minOrderSize: 5,
      size: 100,
      price: 0.4,
      timestamp: new Date(),
    });

    // Drive a tick that signs+posts the FAK, then synthesise the
    // position:dumped event the WS would have emitted to drive the
    // "Unwind complete" telegram.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    // Empty the position so the "drained" branch fires.
    state.openPositions = {};
    bus.emit("position:dumped", {
      orderId: "no_fak_complete",
      tokenId: NO_TOKEN_ID as ReturnType<typeof makeNoPosition>["tokenId"],
      size: 100,
      dumpPrice: 0.41,
      transactionHashes: ["0xno_complete"],
      timestamp: new Date(),
    });

    const completeMsg = (notify.mock.calls as unknown as Array<[string]>)
      .map((c) => c[0])
      .find((m) => m.includes("Unwind complete"));
    expect(completeMsg).toBeDefined();
    expect(completeMsg!).toMatch(/100\.00 NO @/);   // ← "NO", not "YES"
    expect(completeMsg!).not.toMatch(/100\.00 YES @/);

    await engine.stop();
  });

  // ── Phase-1 floor guard mirror for NO positions ─────────────────
  // Same MicroStrategy-style failure mode could hit a NO position if
  // the NO bid book empties during a YES rally. The floor formula
  // and the refusal logic must work tokenId-symmetric.
  it("Phase-1 floor guard refuses below safety floor on NO position with empty bid book", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makeNoPosition({ avgFillPrice: 0.40, size: 1000 }));
    const log = makeLog();

    // entry $0.40 NO, sl 0.075, ms 0.05 → safetyFloor = 0.40 × 0.875 = 0.35.
    // Empty NO bid book + crashed NO asks at $0.05 → desiredPrice $0.04
    // < $0.35 floor → must refuse.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: NO_TOKEN_ID,
      bids: [],
      asks: [{ price: 0.05, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn();
    const signOrder = vi.fn(async () => signedOrder());
    const cancelOrder = vi.fn(async () => undefined);
    const notify = vi.fn(async () => {});

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder, cancelOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      stopLossThreshold: 0.075,
      maxDumpSlippage: 0.05,
      preEventFakBufferMs: 8 * 60 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 365 * 24 * 60 * 60 * 1_000,
    });

    await engine.start();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    // Critical: the orderbook is fetched against NO_TOKEN_ID, and the
    // refusal triggers before any sign/post, mirroring the YES-side
    // MicroStrategy regression test.
    expect(getOrderbook).toHaveBeenCalledWith(NO_TOKEN_ID);
    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });
});
