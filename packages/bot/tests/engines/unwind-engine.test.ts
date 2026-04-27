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

  it("single HTTP error from postOrder stays silent (Phase-2 throttle); no dump event emitted", async () => {
    // The `🚨 FAK failed` telegram is now throttled — earlier failures
    // stay silent and the operator only sees a single alert after 10
    // consecutive failures (PHASE2_GIVE_UP_AFTER_FAILURES). A one-off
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

    // No `🚨 FAK failed` alert yet — only one failure has occurred. The
    // `🛑 FAK triggered` lifecycle telegram fires once and is filtered
    // out by errorNotifyCalls.
    const errorNotifs = errorNotifyCalls(notify);
    expect(errorNotifs).toHaveLength(0);
    expect(dumped).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("orderbook fetch failures: throttled — silent on first miss, compact alert after streak", async () => {
    // Was: verbose 5-line telegram on every tick (channel spam during
    // transient outages). Now: silent until ALERT_AFTER_FAILURES (3)
    // consecutive failures, then a single compact alert in the
    // FAK-triggered style.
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
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // First and second failures — silent.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(0);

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

  it("forced exit + book below floor: throttled `FAK held` telegram fires after 3 ticks", async () => {
    // Operator visibility: when Phase 2 fires but bestBid stays below
    // the safety floor for a sustained period, the operator gets one
    // compact telegram. Without this, a position could hold silently
    // through an event resolution.
    const bus = new EventEmitter<BotEvents>();
    const store = makeStore(makePosition({ avgFillPrice: 0.5, size: 10 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      // bestBid 0.40 < floor 0.425
      bids: [{ price: 0.4, size: 10 }],
      asks: [{ price: 0.55, size: 500 }],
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
      maxDumpSlippage: 0.10, // floor = 0.425
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await engine.start();

    // Tick 1 — silent.
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    // Tick 2 — silent.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    // Tick 3 — alert fires once.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    const errors = errorNotifyCalls(notify);
    expect(errors).toHaveLength(1);
    expect(errors[0]!).toMatch(/FAK held/);
    expect(errors[0]!).toMatch(/book below safety floor/);
    expect(errors[0]!).toMatch(/floor \$0\.42/); // 0.425 truncated by toFixed(2)

    // Tick 4 — already alerted, stays silent.
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(errorNotifyCalls(notify)).toHaveLength(1);

    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("forced exit + bestBid below safety floor: FAK refused (no $0.01 sweep), no order posted", async () => {
    // Galatasaray-style scenario. Even on a forced path (preEventFakBufferMs=0
    // → every tick is a forced FAK), the FAK limit is bounded by the
    // safety floor `avgFillPrice × (1 − stopLoss − slippage)`. If the
    // book's best bid sits below that floor, `selectDumpPrice` refuses
    // and Phase 2 skips the tick — no FAK, no $0.01 sweep telegram, no
    // catastrophic loss.
    //
    // Position: 10 tokens at avgFillPrice $0.50.
    // stopLoss 0.05, slippage 0.10 → safetyFloor = 0.50 × 0.85 = $0.425.
    // Book: 2 tokens @ $0.40 + 100 tokens @ $0.01.
    // bestBid $0.40 < safetyFloor $0.425 → REFUSE (skip tick).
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
    const postOrder = vi.fn();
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

    // Refused upstream by selectDumpPrice — neither sign nor post called.
    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();
    expect(dumped).not.toHaveBeenCalled();
    // No telegram either — the slippage_exceeded log line is structured
    // log only; the operator's `🚨 FAK failed` alert is reserved for
    // hard errors (sign / HTTP).
    expect(errorNotifyCalls(notify)).toHaveLength(0);

    await engine.stop();
  });

  it("forced exit + healthy book absorbs full size: FAK proceeds at safety floor limit", async () => {
    // Healthy book: 50 tokens at the top. The FAK limit is clamped to
    // safetyFloor (=$0.425) — the deep $0.01 stub is irrelevant because
    // the limit excludes it. Actual fills occur at top of book ($0.48);
    // the limit only matters if the top-of-book vanishes mid-flight.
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

  it("sub-minimum position + book below floor: held by floor (still safe, not silently stuck)", async () => {
    // Same setup as above but with a hostile book (bestBid below safety
    // floor). The force-FAK path STILL applies the safety-floor invariant.
    // selectDumpPrice refuses, fakHeldByFloor streak counts up, and the
    // operator gets the `⏸️ FAK held` alert after 3 ticks. No catastrophic
    // sub-minimum dump.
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

    // Floor = 0.4 × 0.85 = 0.34. bestBid 0.30 < 0.34 → refuse.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.30, size: 1000 }],
      asks: [{ price: 0.42, size: 500 }],
      timestamp: new Date(),
    }));
    const signOrder = vi.fn(async () => signedOrder());
    const postOrder = vi.fn();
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

    // Tick 1, 2, 3 — silent until threshold.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();
      await Promise.resolve();
    }

    // No FAK was signed (held by floor).
    expect(signOrder).not.toHaveBeenCalled();
    expect(postOrder).not.toHaveBeenCalled();
    // Operator alert fires once after 3 refusals.
    const errors = errorNotifyCalls(notify);
    expect(errors).toHaveLength(1);
    expect(errors[0]!).toMatch(/FAK held/);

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

    // Set up event timing so exactly the requested trigger fires.
    let eventStartTime: string | null;
    let preEventFakBufferMs: number;
    let fallbackAbsoluteTimeoutMs: number;
    let escalateMarketRemoved = false;

    switch (opts.trigger) {
      case "pre_event":
        // Event 1h from now, buffer 8h → we're inside the buffer.
        eventStartTime = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 365 * 24 * 60 * 60 * 1_000;
        break;
      case "fallback":
        // No eventStartTime → fallback timer applies. firstFilledAt is
        // 48h ago, fallback set to 1h, so timeout has elapsed.
        eventStartTime = null;
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 60 * 60 * 1_000;
        break;
      case "market_removed":
        // Long-far event so pre-event doesn't fire; trigger via bus event.
        eventStartTime = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString();
        preEventFakBufferMs = 8 * 60 * 60 * 1_000;
        fallbackAbsoluteTimeoutMs = 365 * 24 * 60 * 60 * 1_000;
        escalateMarketRemoved = true;
        break;
      case "panic":
        // Long-far event so pre-event/fallback don't fire; the depth-aware
        // panic trigger will fire if the walked avg over `size` drops below
        // `avgFillPrice × (1 − stopLossThreshold)`.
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
      // Default: top is well above any reasonable floor, deep stub at $0.01
      // so dumpPrice is forced to clamp to the floor (otherwise it'd
      // equal worstBid).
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
  // Each row: (avgFillPrice, stopLoss, slippage, expectedFloor) — the
  // pure arithmetic of `entry × (1 − stop − slip)` rounded UP to a 1¢
  // tick. Test forces dumpPrice to clamp to floor by giving the book a
  // deep $0.01 stub as worstBid, so the signed price should equal
  // ceilToTick(floor, 0.01).
  const floorCases = [
    { avgFillPrice: 0.50, stopLossThreshold: 0.00, maxDumpSlippage: 0.00, expected: 0.50 },
    { avgFillPrice: 0.50, stopLossThreshold: 0.05, maxDumpSlippage: 0.00, expected: 0.48 }, // 0.475 → ceil 0.48
    { avgFillPrice: 0.50, stopLossThreshold: 0.00, maxDumpSlippage: 0.05, expected: 0.48 }, // 0.475 → ceil 0.48
    { avgFillPrice: 0.50, stopLossThreshold: 0.05, maxDumpSlippage: 0.10, expected: 0.43 }, // 0.425 → ceil 0.43
    { avgFillPrice: 0.50, stopLossThreshold: 0.05, maxDumpSlippage: 0.40, expected: 0.28 }, // 0.275 → ceil 0.28
    { avgFillPrice: 0.74, stopLossThreshold: 0.05, maxDumpSlippage: 0.10, expected: 0.63 }, // 0.629 → ceil 0.63 (Galatasaray)
    { avgFillPrice: 0.20, stopLossThreshold: 0.05, maxDumpSlippage: 0.10, expected: 0.17 }, // 0.170 → 0.17
    { avgFillPrice: 0.95, stopLossThreshold: 0.05, maxDumpSlippage: 0.05, expected: 0.86 }, // 0.855 → ceil 0.86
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
      // The actual (unrounded) floor must always be a lower bound on
      // the signed price — ceilToTick can only round UP.
      const rawFloor = c.avgFillPrice * (1 - c.stopLossThreshold - c.maxDumpSlippage);
      expect(signed!).toBeGreaterThanOrEqual(rawFloor - 1e-9);
    });
  }

  // ── B. Boundary behavior at the floor ───────────────────────────
  it("bestBid exactly at the floor: proceeds, signs at floor", async () => {
    // entry $0.50, stop 5%, slip 5% → floor = 0.45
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

  it("bestBid one tick BELOW the floor: refused, no FAK signed", async () => {
    // entry $0.50, stop 5%, slip 5% → floor = 0.45. bestBid 0.44 < 0.45 → refuse.
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.05,
      bids: [{ price: 0.44, size: 1 }, { price: 0.01, size: 1000 }],
      trigger: "pre_event",
    });
    expect(signed).toBeUndefined();
  });

  it("bestBid one tick ABOVE the floor: proceeds, signs at floor (worstBid below)", async () => {
    // entry $0.50, stop 5%, slip 5% → floor = 0.45. bestBid 0.46, worstBid 0.01.
    // dumpPrice = max(worstBid, floor) = 0.45.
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

  it("worstBid above the floor: signs at worstBid (not the floor)", async () => {
    // entry $0.50, stop 5%, slip 10% → floor = 0.425. worstBid 0.46 > floor.
    // dumpPrice = max(0.46, 0.425) = 0.46. ceilToTick is no-op (already on tick).
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0.05,
      maxDumpSlippage: 0.10,
      bids: [{ price: 0.50, size: 1 }, { price: 0.46, size: 1 }],
      trigger: "pre_event",
    });
    expect(signed).toBeDefined();
    expect(signed!).toBeCloseTo(0.46, 5);
  });

  // ── C. Same floor across all trigger paths ──────────────────────
  // The cardinal invariant: regardless of WHY Phase 2 fired, the same
  // (entry, stop, slippage) tuple produces the same signed price for
  // the same book. If any path bypasses the floor formula, this breaks.
  for (const trigger of ["pre_event", "fallback", "market_removed", "panic"] as const) {
    it(`trigger=${trigger}: same floor formula produces same signed price`, async () => {
      // Use a panic-friendly book so even the panic case fires:
      // walked avg over 10 tokens against (entry $0.50, stop 5%) floor
      // = 0.475. Make walkedAvg drop below that.
      // Book: [{$0.45, 10}] → walkedAvg = $0.45 < $0.475 → panic. dumpPrice
      // = max(worstBid=$0.45, floor=$0.425) = $0.45. signed = $0.45.
      const signed = await signedFakPrice({
        avgFillPrice: 0.5,
        stopLossThreshold: 0.05,
        maxDumpSlippage: 0.10,
        bids: [{ price: 0.45, size: 10 }],
        trigger,
      });
      expect(signed).toBeDefined();
      expect(signed!).toBeCloseTo(0.45, 5);
      // And the structural invariant: signed ≥ floor (0.425).
      expect(signed!).toBeGreaterThanOrEqual(0.425 - 1e-9);
    });
  }

  // ── D. ceilToTick never lands below the floor ───────────────────
  // Sweep a range of avgFillPrice values that produce floors at
  // arbitrary fractions of a tick. Verify the signed price is always
  // ≥ raw floor — ceilToTick must round UP, never down.
  it("ceilToTick lifts off-grid floors UP — signed price always ≥ raw floor", async () => {
    // 0.01 tick. Use entry values that produce floors at 1.7e-3, 5.3e-3,
    // etc. away from a tick boundary.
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
      // Always at-or-above the raw floor. Tolerance for FP noise is
      // ~1e-9 because PRICE_SCALE=10000 in ceilToTick.
      expect(signed!).toBeGreaterThanOrEqual(rawFloor - 1e-9);
      // And within one tick of it (rounded up to the tick).
      expect(signed!).toBeLessThanOrEqual(rawFloor + 0.01 + 1e-9);
    }
  });

  // ── E. Slippage = 0 + stop = 0 → floor = entry ──────────────────
  // The "no tolerance" config: any sell below entry is refused. Useful
  // for operators who'd rather hold than realize any loss at all.
  it("zero stopLoss + zero slippage: refuses any FAK below entry price", async () => {
    // floor = entry = $0.50. bestBid 0.49 < 0.50 → refuse.
    const signed = await signedFakPrice({
      avgFillPrice: 0.5,
      stopLossThreshold: 0,
      maxDumpSlippage: 0,
      bids: [{ price: 0.49, size: 100 }],
      trigger: "pre_event",
    });
    expect(signed).toBeUndefined();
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
    // entry $0.500, stop 5%, slip 10% → raw floor = 0.425.
    // tick = 0.001 → ceilToTick(0.425, 0.001) = 0.425 (already on tick).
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
});
