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

function makeStore(position?: OpenPosition) {
  const state = {
    markets: {},
    marketConfigs: {},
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
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(dumped).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    // No HTTP error — notifier stays silent.
    expect(notify).not.toHaveBeenCalled();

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
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(dumped).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("clamps spreadCost to 0 when dump price exceeds avgFillPrice (favorable exit)", async () => {
    const bus = new EventEmitter<BotEvents>();
    // avgFillPrice 0.40, dump at 0.48 → raw (0.40 - 0.48) * 10 = -0.8 → clamp to 0.
    const store = makeStore(makePosition({ avgFillPrice: 0.4 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.52, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "dump_favorable",
      status: "matched",
      makingAmount: 10,
      takingAmount: 4.8, // avg 0.48
      transactionsHashes: ["0xfavorable"],
    }));
    const signOrder = vi.fn(async () => signedOrder());

    // The unwind engine emits dump:submitted (not lp:dump-completed directly —
    // that fires from the fill-handler on WS MINED). spreadCost is computed and
    // stored in dump:submitted; here we verify the clamp-to-0 logic.
    const submittedEvents: BotEvents["dump:submitted"][0][] = [];
    bus.on("dump:submitted", (e) => submittedEvents.push(e));

    const engine = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 50,
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(submittedEvents).toHaveLength(1);
    expect(submittedEvents[0]!.spreadCost).toBe(0);

    await engine.stop();
  });

  it("notifier fires on HTTP error from postOrder; no dump event emitted", async () => {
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
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();
    await Promise.resolve();

    expect(notify).toHaveBeenCalledTimes(1);
    expect((notify.mock.calls as unknown as Array<[string]>)[0]![0]).toMatch(/HTTP error posting FAK/);
    expect((notify.mock.calls as unknown as Array<[string]>)[0]![0]).toMatch(/HTTP 503/);
    expect(dumped).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("notifier fires on getOrderbook HTTP error", async () => {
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
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();

    expect(notify).toHaveBeenCalledTimes(1);
    expect((notify.mock.calls as unknown as Array<[string]>)[0]![0]).toMatch(/could not fetch orderbook/);
    expect(postOrder).not.toHaveBeenCalled();

    await engine.stop();
  });

  it("skips tick when dump price exceeds slippage budget (book too thin)", async () => {
    const bus = new EventEmitter<BotEvents>();
    // avgFillPrice 0.50, slippage budget 0.05 → floor 0.45. Only bid at 0.40.
    const store = makeStore(makePosition({ avgFillPrice: 0.5 }));
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      bids: [{ price: 0.4, size: 500 }],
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
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
    });

    await engine.start();
    await vi.advanceTimersByTimeAsync(75);
    await Promise.resolve();

    // No order posted, no notifier (slippage skip is normal — not an error).
    expect(postOrder).not.toHaveBeenCalled();
    expect(signOrder).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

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
      maxDumpSlippage: 0.05,
      // Force Phase 2 FAK path for tests that assert historical behaviour.
      passiveUnwindTimeoutMs: 0,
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
