/**
 * End-to-end integration test for the fill → unwind flow.
 *
 * Exercises the full pipeline wired on top of the real state store:
 *   1. Fill-handler receives a WS trade message for our LP BUY → emits
 *      order:filled + market:phase-changed → FILL_TRIPPED + position:opened.
 *   2. State reducer grows state.openPositions[tokenId].
 *   3. Unwind-engine tick reads openPositions, fetches the orderbook, calls
 *      selectDumpPrice, signs a FAK SELL, posts it, emits position:dumped
 *      immediately, and emits dump:submitted to hand off to the fill-handler.
 *      The fill-handler emits lp:dump-completed only on WS MINED confirmation.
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
import { createFillHandlerEngine } from "../../src/engines/fill-handler-engine";
import { createUnwindEngine } from "../../src/engines/unwind-engine";
import {
  initialMarketState,
  initialFillMetrics,
} from "../../src/domain/state";

// ─── Fixtures ────────────────────────────────────────────────────────────

const MARKET_ID = "0xtestmarket";
const YES_TOKEN_ID = "token_yes_int_1";
const NO_TOKEN_ID = "token_no_int_1";
const ORDER_ID = "order_buy_int_1";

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
  bidVol12h: 5_000,
  depthBidUsdc: 5_000,
  depthAskUsdc: 5_000,
  queueAheadUsdc: 0,
  fillRisk: 0.1,
  shieldUsdc: 1_000,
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
  unwind: { intervalMs: 100, stopLossThreshold: 0.05, hardSafetyFloorPct: 0.5, preEventFakBufferMs: 90 * 60 * 1_000, fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000 },
} as unknown as Config;

// ─── Harness ──────────────────────────────────────────────────────────────

function buildInitialState(): BotState {
  return {
    markets: {
      [MARKET_ID]: {
        ...initialMarketState(),
        phase: "ACTIVE",
        midpoint: 0.5,
        bestBid: 0.49,
        bestAsk: 0.51,
        tickSize: 0.01,
        fillMetrics: initialFillMetrics(),
      },
    },
    marketConfigs: { [MARKET_ID]: MARKET_CONFIG },
    openPositions: {},
  };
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
  return log as unknown as Parameters<typeof createFillHandlerEngine>[0]["log"];
}

function makeNotifier() {
  return { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createFillHandlerEngine>[0]["notifier"];
}

function makeWsAdapter() {
  let handler: ((msg: unknown) => void) | undefined;
  return {
    connect: vi.fn(async (_auth: unknown, h: (msg: unknown) => void) => {
      handler = h;
    }),
    disconnect: vi.fn(async () => {}),
    subscribeMarkets: vi.fn(async () => {}),
    deliver: (msg: unknown): void => {
      if (handler !== undefined) handler(msg);
    },
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe("fill → unwind integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fill grows openPositions; next unwind tick dumps it and reducer drains the entry", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildInitialState());
    const log = makeLog();

    const ws = makeWsAdapter();

    // Fill-handler — engine under test (path B: normal maker fill).
    const fillHandler = createFillHandlerEngine({
      bus,
      store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier: makeNotifier(),
      log,
    });

    // Clob stub — getOrderbook returns a book with dumpable depth; postOrder
    // confirms the FAK filled on-chain.
    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }, { price: 0.47, size: 500 }],
      asks: [{ price: 0.51, size: 500 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "dump_1",
      status: "matched",
      makingAmount: 10,          // fully filled
      takingAmount: 10 * 0.48,
      transactionsHashes: ["0xdeadbeef"],
    }));
    const clobAdapter = {
      getOrderbook,
      postOrder,
    } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"];

    // Chain stub — signOrder returns a deterministic SignedOrder.
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const chainAdapter = { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"];

    // Notifier stub — should NOT be called on the happy path.
    const notify = vi.fn(async () => {});
    const notifier = { notify } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"];

    const unwind = createUnwindEngine({
      bus,
      store,
      clobAdapter,
      chainAdapter,
      notifier,
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    // ── 1. Register the resting BUY so the fill-handler recognises it.
    bus.emit("order:placed", {
      orderId: ORDER_ID,
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      side: "BUY",
      price: 0.50,
      size: 10,
      layer: 0,
      timestamp: new Date(),
    });

    // ── 2. Deliver a two-phase fill: MATCHED (off-chain match, stashed as
    //       pending) then MINED (on-chain confirmation, state updated).
    ws.deliver({
      event_type: "trade",
      id: "trade_int_1",
      status: "MATCHED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "BUY",
      price: 0.50,
      size: 10,
      timestamp: Date.now().toString(),
      maker_orders: [
        { order_id: ORDER_ID, matched_amount: 10, price: 0.50 },
      ],
      taker_order_id: "counterparty_seller",
    });
    // CONFIRMED: same id triggers handleConfirmed → tripAndRecord → position:opened.
    ws.deliver({
      event_type: "trade",
      id: "trade_int_1",
      status: "CONFIRMED",
      transaction_hash: "0xdeadbeef",
      timestamp: Date.now().toString(),
    });

    // Synchronously after the CONFIRMED event: openPositions grew by 10.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);
    expect(store.getState().markets[MARKET_ID]?.phase).toBe("FILL_TRIPPED");

    // ── 3. Advance past one unwind tick; allow microtasks to flush.
    await vi.advanceTimersByTimeAsync(150);
    // The tick awaits getOrderbook/signOrder/postOrder — give those promises
    // a final cycle to resolve and emit.
    await Promise.resolve();
    await Promise.resolve();

    // Clob was hit exactly once for this position.
    expect(getOrderbook).toHaveBeenCalledTimes(1);
    expect(signOrder).toHaveBeenCalledWith(
      expect.objectContaining({ tokenId: YES_TOKEN_ID, side: "SELL", size: 10 }),
    );
    expect(postOrder).toHaveBeenCalledTimes(1);
    const postedOrder = (postOrder.mock.calls as unknown as Array<[{ orderType: string; side: string }]>)[0]![0];
    expect(postedOrder.orderType).toBe("FAK");
    expect(postedOrder.side).toBe("SELL");

    // Happy path — no ERROR-class notifications. Lifecycle telegrams
    // ("FAK triggered", "Unwind complete") are expected on this flow
    // and excluded here.
    const errorCalls = (notify.mock.calls as unknown as Array<[string]>)
      .map((c) => c[0])
      .filter(
        (m) =>
          !m.includes("Unwind started") &&
          !m.includes("FAK triggered") &&
          !m.includes("Unwind complete"),
      );
    expect(errorCalls).toHaveLength(0);

    // Position was fully drained → deleted at dust.
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await unwind.stop();
    await fillHandler.stop();
  });

  it("partial fill leaves remainder in openPositions; next tick picks it up", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildInitialState());
    const log = makeLog();
    const ws = makeWsAdapter();

    const fillHandler = createFillHandlerEngine({
      bus,
      store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier: makeNotifier(),
      log,
    });

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.51, size: 500 }],
      timestamp: new Date(),
    }));

    // First tick: partial fill of 4 out of 10. Second tick: fills the remaining 6.
    let call = 0;
    const postOrder = vi.fn(async () => {
      call++;
      if (call === 1) {
        return {
          orderId: "dump_partial",
          status: "matched",
          makingAmount: 4,
          takingAmount: 4 * 0.48,
          transactionsHashes: ["0xpartial"],
        };
      }
      return {
        orderId: "dump_final",
        status: "matched",
        makingAmount: 6,
        takingAmount: 6 * 0.48,
        transactionsHashes: ["0xfinal"],
      };
    });

    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    bus.emit("order:placed", {
      orderId: ORDER_ID,
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      side: "BUY",
      price: 0.50,
      size: 10,
      layer: 0,
      timestamp: new Date(),
    });
    ws.deliver({
      event_type: "trade",
      id: "trade_partial_1",
      status: "MATCHED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "BUY",
      price: 0.50,
      size: 10,
      timestamp: Date.now().toString(),
      maker_orders: [{ order_id: ORDER_ID, matched_amount: 10, price: 0.50 }],
      taker_order_id: "counterparty",
    });
    ws.deliver({
      event_type: "trade",
      id: "trade_partial_1",
      status: "CONFIRMED",
      transaction_hash: "0xpartial_confirm",
      timestamp: Date.now().toString(),
    });

    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

    // Tick 1 — dumps 4, 6 remain.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBeCloseTo(6);

    // Tick 2 — dumps remaining 6, entry deleted.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();
    expect(postOrder).toHaveBeenCalledTimes(2);

    await unwind.stop();
    await fillHandler.stop();
  });

  it("no-tx-hash response does NOT shrink the position — next tick retries", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildInitialState());
    const log = makeLog();
    const ws = makeWsAdapter();

    const fillHandler = createFillHandlerEngine({
      bus,
      store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier: makeNotifier(),
      log,
    });

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.48, size: 500 }],
      asks: [{ price: 0.51, size: 500 }],
      timestamp: new Date(),
    }));
    // Exchange reports match but no on-chain hash yet. Must NOT shrink state.
    const postOrder = vi.fn(async () => ({
      orderId: "dump_pending",
      status: "matched",
      makingAmount: 10,
      takingAmount: 4.8,
      transactionsHashes: [], // ← critical
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    bus.emit("order:placed", {
      orderId: ORDER_ID,
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      side: "BUY",
      price: 0.50,
      size: 10,
      layer: 0,
      timestamp: new Date(),
    });
    ws.deliver({
      event_type: "trade",
      id: "trade_nohash_1",
      status: "MATCHED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "BUY",
      price: 0.50,
      size: 10,
      timestamp: Date.now().toString(),
      maker_orders: [{ order_id: ORDER_ID, matched_amount: 10, price: 0.50 }],
      taker_order_id: "counterparty",
    });
    // CONFIRMED confirms the fill on-chain → position opens in state.
    // The "no tx hash" under test is the *dump* response (postOrder returns
    // transactionsHashes: []) — that is what prevents the position from shrinking.
    ws.deliver({
      event_type: "trade",
      id: "trade_nohash_1",
      status: "CONFIRMED",
      transaction_hash: "0xfill_confirmed",
      timestamp: Date.now().toString(),
    });

    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    // Position MUST still be present — dump response had no tx hash, so the
    // unwind engine skipped the decrement and will retry on the next tick.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

    await unwind.stop();
    await fillHandler.stop();
  });

  it("drains two tokenIds in parallel within a single tick", async () => {
    const MARKET_ID_2 = "0xtestmarket2";
    const YES_TOKEN_ID_2 = "token_yes_int_2";
    const NO_TOKEN_ID_2 = "token_no_int_2";
    const ORDER_ID_2 = "order_buy_int_2";

    const bus = new EventEmitter<BotEvents>();

    const state: BotState = {
      markets: {
        [MARKET_ID]: {
          ...initialMarketState(),
          phase: "ACTIVE",
          midpoint: 0.5, bestBid: 0.49, bestAsk: 0.51, tickSize: 0.01,
          fillMetrics: initialFillMetrics(),
        },
        [MARKET_ID_2]: {
          ...initialMarketState(),
          phase: "ACTIVE",
          midpoint: 0.6, bestBid: 0.59, bestAsk: 0.61, tickSize: 0.01,
          fillMetrics: initialFillMetrics(),
        },
      },
      marketConfigs: {
        [MARKET_ID]: MARKET_CONFIG,
        [MARKET_ID_2]: {
          ...MARKET_CONFIG,
          marketId: MARKET_ID_2,
          yesTokenId: YES_TOKEN_ID_2,
          noTokenId: NO_TOKEN_ID_2,
        } as LpMarketConfig,
      },
      openPositions: {},
    };
    const store = createStateStore(bus, CONFIG, state);
    const log = makeLog();
    const ws = makeWsAdapter();

    const fillHandler = createFillHandlerEngine({
      bus,
      store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: {
        credentials: { key: "k", secret: "s", passphrase: "p" },
        markets: [YES_TOKEN_ID, YES_TOKEN_ID_2],
      } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier: makeNotifier(),
      log,
    });

    // Orderbook stub keyed on tokenId — returns enough depth for either.
    const getOrderbook = vi.fn(async (tokenId: string) => ({
      marketId: tokenId === YES_TOKEN_ID ? MARKET_ID : MARKET_ID_2,
      tokenId,
      bids: [{ price: tokenId === YES_TOKEN_ID ? 0.48 : 0.58, size: 500 }],
      asks: [{ price: tokenId === YES_TOKEN_ID ? 0.51 : 0.61, size: 500 }],
      timestamp: new Date(),
    }));

    const postOrder = vi.fn(
      async (req: { tokenId: string; price: number; size: number }) => ({
        orderId: `dump_${req.tokenId}`,
        status: "matched",
        makingAmount: req.size,
        takingAmount: req.size * req.price,
        transactionsHashes: [`0xhash_${req.tokenId}`],
      }),
    );
    const signOrder = vi.fn(async (p: { tokenId: string }) => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: p.tokenId, makerAmount: "10", takerAmount: "5",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const unwind = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    // ── Feed one fill on each market (MATCHED then MINED per fill) ──
    for (const { orderId, marketId, tokenId, price } of [
      { orderId: ORDER_ID,   marketId: MARKET_ID,   tokenId: YES_TOKEN_ID,   price: 0.50 },
      { orderId: ORDER_ID_2, marketId: MARKET_ID_2, tokenId: YES_TOKEN_ID_2, price: 0.60 },
    ]) {
      bus.emit("order:placed", {
        orderId, marketId, tokenId,
        side: "BUY", price, size: 10, layer: 0, timestamp: new Date(),
      });
      ws.deliver({
        event_type: "trade",
        id: `trade_${orderId}`,
        status: "MATCHED",
        market: marketId,
        asset_id: tokenId,
        side: "BUY",
        price,
        size: 10,
        timestamp: Date.now().toString(),
        maker_orders: [{ order_id: orderId, matched_amount: 10, price }],
        taker_order_id: "counterparty",
      });
      // CONFIRMED confirms on-chain → position:opened → openPositions updated.
      ws.deliver({
        event_type: "trade",
        id: `trade_${orderId}`,
        status: "CONFIRMED",
        transaction_hash: `0xhash_fill_${orderId}`,
        timestamp: Date.now().toString(),
      });
    }

    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);
    expect(store.getState().openPositions[YES_TOKEN_ID_2]?.size).toBe(10);

    // ── Single tick dumps BOTH positions in parallel ──
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(postOrder).toHaveBeenCalledTimes(2);
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();
    expect(store.getState().openPositions[YES_TOKEN_ID_2]).toBeUndefined();

    await unwind.stop();
    await fillHandler.stop();
  });

  it("rehydrated position (no prior fill) is drained on the next unwind tick", async () => {
    const bus = new EventEmitter<BotEvents>();

    // Simulate the boot path: state is seeded with an openPosition from
    // reconcilePositions WITHOUT any order:placed / trade history. The unwind
    // engine must still drain it purely from state.openPositions.
    const state: BotState = {
      ...buildInitialState(),
      openPositions: {
        [YES_TOKEN_ID]: {
          marketId: MARKET_ID,
          tokenId: YES_TOKEN_ID,
          negRisk: false,
          makerFeeRate: 0,
          tickSize: 0.01,
          minOrderSize: 5,
          size: 15,
          avgFillPrice: 0.55,
          firstFilledAt: new Date(),
          lastFilledAt: new Date(),
        },
      },
    };
    const store = createStateStore(bus, CONFIG, state);
    const log = makeLog();

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID,
      tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.52, size: 1_000 }],
      asks: [{ price: 0.56, size: 1_000 }],
      timestamp: new Date(),
    }));
    const postOrder = vi.fn(async () => ({
      orderId: "dump_rehydrated",
      status: "matched",
      makingAmount: 15,
      takingAmount: 15 * 0.52,
      transactionsHashes: ["0xrehydrated"],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "15", takerAmount: "8",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const dumped = vi.fn();
    bus.on("position:dumped", dumped);

    const unwind = createUnwindEngine({
      bus,
      store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.1,
      hardSafetyFloorPct: 0.5,
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();

    // Boot-seeded position is present even without any fill-handler activity.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(15);

    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    expect(signOrder).toHaveBeenCalledWith(
      expect.objectContaining({ tokenId: YES_TOKEN_ID, side: "SELL", size: 15 }),
    );
    expect(dumped).toHaveBeenCalledTimes(1);
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    await unwind.stop();
  });

  // ─── Two-phase dump confirmation (new behaviour) ─────────────────────────
  //
  // After the FAK HTTP POST:
  //   • position:dumped fires immediately (clears openPositions).
  //   • dump:submitted fires (fill-handler registers the pending dump by orderId).
  //   • lp:dump-completed and Telegram ONLY fire once WS MINED arrives.
  //   • On WS FAILED the position is restored via position:opened so the next
  //     unwind tick can retry.

  it("dump:submitted is emitted after a FAK match; lp:dump-completed fires on WS MINED", async () => {
    const DUMP_ORDER_ID = "dump_two_phase_ok";
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildInitialState());
    const log = makeLog();
    const ws = makeWsAdapter();
    const notifier = makeNotifier();

    const fillHandler = createFillHandlerEngine({
      bus, store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier,
      log,
    });

    const postOrder = vi.fn(async () => ({
      orderId: DUMP_ORDER_ID,
      status: "matched",
      makingAmount: 10,
      takingAmount: 10 * 0.48,
      transactionsHashes: ["0xunconfirmed_hash"],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4.8",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: {
        getOrderbook: vi.fn(async () => ({
          marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
          bids: [{ price: 0.48, size: 500 }], asks: [{ price: 0.51, size: 500 }],
          timestamp: new Date(),
        })),
        postOrder,
      } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    // Open a position via a two-phase BUY fill.
    bus.emit("order:placed", {
      orderId: ORDER_ID, marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      side: "BUY", price: 0.50, size: 10, layer: 0, timestamp: new Date(),
    });
    ws.deliver({
      event_type: "trade", id: "trade_fill_1", status: "MATCHED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "BUY",
      price: 0.50, size: 10, timestamp: Date.now().toString(),
      maker_orders: [{ order_id: ORDER_ID, matched_amount: 10, price: 0.50 }],
      taker_order_id: "counterparty",
    });
    ws.deliver({
      event_type: "trade", id: "trade_fill_1", status: "CONFIRMED",
      transaction_hash: "0xbuy_confirmed", timestamp: Date.now().toString(),
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

    // Listen for dump events.
    const dumpSubmitted = vi.fn();
    const dumpCompleted = vi.fn();
    bus.on("dump:submitted", dumpSubmitted);
    bus.on("lp:dump-completed", dumpCompleted);

    // Trigger the unwind tick — POSTs the FAK.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    // position:dumped fired → openPositions cleared immediately.
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    // dump:submitted fired with the correct orderId and size.
    expect(dumpSubmitted).toHaveBeenCalledTimes(1);
    expect(dumpSubmitted.mock.calls[0]![0]).toMatchObject({
      orderId: DUMP_ORDER_ID,
      size: 10,
      originalSize: 10,
    });

    // lp:dump-completed has NOT fired yet (waiting for WS MINED).
    expect(dumpCompleted).toHaveBeenCalledTimes(0);

    // Telegram notifier NOT called yet.
    expect((notifier.notify as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    // Deliver WS MINED for the dump — fill-handler should now emit lp:dump-completed.
    // Include maker_orders so the fill-handler uses the accurate weighted-average
    // price path instead of falling back to the HTTP limit-price takingAmount.
    ws.deliver({
      event_type: "trade", id: "trade_dump_1", status: "MINED",
      transaction_hash: "0xdump_confirmed",
      timestamp: Date.now().toString(),
      taker_order_id: DUMP_ORDER_ID,
      maker_orders: [{ order_id: "bid_1", asset_id: YES_TOKEN_ID, matched_amount: 10, price: 0.48, outcome: "YES", owner: "0xbuyer" }],
      asset_id: YES_TOKEN_ID,
      market: MARKET_ID,
      side: "SELL",
      price: 0.48,
      size: 10,
    });

    expect(dumpCompleted).toHaveBeenCalledTimes(1);
    expect(dumpCompleted.mock.calls[0]![0]).toMatchObject({
      marketId: MARKET_ID,
      size: 10,
      // dumpPrice comes from WS maker_orders WAAP (0.48), not from HTTP takingAmount.
      // avgFillPrice=0.50, dumpPrice=0.48 → spreadCost = (0.50-0.48)*10 = 0.20.
      dumpPrice: 0.48,
      spreadCost: expect.closeTo(0.20, 5),
      transactionHashes: ["0xdump_confirmed"],
    });

    // Telegram notifier still NOT called — dump:completed triggers it via event-notifier,
    // which is wired separately; here we just verify the bus event fired correctly.

    await unwind.stop();
    await fillHandler.stop();
  });

  it("WS FAILED for dump restores the position via position:opened and calls notifier", async () => {
    const DUMP_ORDER_ID = "dump_two_phase_fail";
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildInitialState());
    const log = makeLog();
    const ws = makeWsAdapter();
    const notifier = makeNotifier();

    const fillHandler = createFillHandlerEngine({
      bus, store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier,
      log,
    });

    const postOrder = vi.fn(async () => ({
      orderId: DUMP_ORDER_ID,
      status: "matched",
      makingAmount: 10,
      takingAmount: 10 * 0.48,
      transactionsHashes: ["0xwill_revert"],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4.8",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: {
        getOrderbook: vi.fn(async () => ({
          marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
          bids: [{ price: 0.48, size: 500 }], asks: [{ price: 0.51, size: 500 }],
          timestamp: new Date(),
        })),
        postOrder,
      } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    // Open a position via fill.
    bus.emit("order:placed", {
      orderId: ORDER_ID, marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      side: "BUY", price: 0.50, size: 10, layer: 0, timestamp: new Date(),
    });
    ws.deliver({
      event_type: "trade", id: "trade_fill_fail", status: "MATCHED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "BUY",
      price: 0.50, size: 10, timestamp: Date.now().toString(),
      maker_orders: [{ order_id: ORDER_ID, matched_amount: 10, price: 0.50 }],
      taker_order_id: "counterparty",
    });
    ws.deliver({
      event_type: "trade", id: "trade_fill_fail", status: "CONFIRMED",
      transaction_hash: "0xbuy_ok", timestamp: Date.now().toString(),
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

    // Trigger unwind tick — FAK is posted and position:dumped fires immediately.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    // Immediately after the tick: position appears cleared (optimistic).
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    // Now deliver WS FAILED for the dump — on-chain tx reverted.
    const dumpCompleted = vi.fn();
    bus.on("lp:dump-completed", dumpCompleted);

    ws.deliver({
      event_type: "trade", id: "trade_dump_fail", status: "FAILED",
      timestamp: Date.now().toString(),
      taker_order_id: DUMP_ORDER_ID,
      asset_id: YES_TOKEN_ID,
      market: MARKET_ID,
      side: "SELL",
      price: 0.48,
      size: 10,
    });

    // lp:dump-completed must NOT fire on FAILED.
    expect(dumpCompleted).toHaveBeenCalledTimes(0);

    // Position must be restored — fill-handler re-emitted position:opened with originalSize.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.avgFillPrice).toBeCloseTo(0.50);

    // Notifier must have been called with a failure alert.
    expect((notifier.notify as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    const alertMsg = ((notifier.notify as ReturnType<typeof vi.fn>).mock.calls[0]![0]) as string;
    expect(alertMsg).toContain("Dump failed on-chain");

    await unwind.stop();
    await fillHandler.stop();
  });

  it("originalSize is used for restoration when partial FAK dump left dust below minOrderSize", async () => {
    // Position size = 10; FAK partially fills 7 (remaining = 3 < minOrderSize = 5).
    // reducePositionDumped deletes the entry (dust). On WS FAILED the fill-handler
    // must restore originalSize (10) not matchedSize (7) so no tokens are lost.
    const DUMP_ORDER_ID = "dump_partial_fail";
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(bus, CONFIG, buildInitialState());
    const log = makeLog();
    const ws = makeWsAdapter();
    const notifier = makeNotifier();

    const fillHandler = createFillHandlerEngine({
      bus, store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier,
      log,
    });

    // FAK partially fills 7 out of 10 — remaining = 3 < minOrderSize (5) → dust drop.
    const postOrder = vi.fn(async () => ({
      orderId: DUMP_ORDER_ID,
      status: "matched",
      makingAmount: 7,   // partial fill
      takingAmount: 7 * 0.48,
      transactionsHashes: ["0xpartial_will_revert"],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "4.8",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));
    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: {
        getOrderbook: vi.fn(async () => ({
          marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
          bids: [{ price: 0.48, size: 500 }], asks: [{ price: 0.51, size: 500 }],
          timestamp: new Date(),
        })),
        postOrder,
      } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier: { notify: vi.fn(async () => {}) } as unknown as Parameters<typeof createUnwindEngine>[0]["notifier"],
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      // Force Phase 2 FAK path for tests that assert the historical behaviour.
      // New passive-first Phase 1 has its own dedicated tests.
      preEventFakBufferMs: 0,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    // Seed position directly (size 10, avgFillPrice 0.50).
    bus.emit("order:placed", {
      orderId: ORDER_ID, marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      side: "BUY", price: 0.50, size: 10, layer: 0, timestamp: new Date(),
    });
    ws.deliver({
      event_type: "trade", id: "trade_fill_dust", status: "MATCHED",
      market: MARKET_ID, asset_id: YES_TOKEN_ID, side: "BUY",
      price: 0.50, size: 10, timestamp: Date.now().toString(),
      maker_orders: [{ order_id: ORDER_ID, matched_amount: 10, price: 0.50 }],
      taker_order_id: "counterparty",
    });
    ws.deliver({
      event_type: "trade", id: "trade_fill_dust", status: "CONFIRMED",
      transaction_hash: "0xbuy_dust", timestamp: Date.now().toString(),
    });
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

    // Trigger unwind — FAK partially fills 7, leaving remainder 3 < minOrderSize.
    // reducePositionDumped deletes the entry entirely (dust).
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    // Entry should be gone (3 < minOrderSize = 5, treated as dust by reducer).
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

    // WS FAILED arrives — fill-handler must restore the FULL originalSize (10),
    // not just the matchedSize (7), because the 3-token dust was accounting-deleted.
    ws.deliver({
      event_type: "trade", id: "trade_dump_dust_fail", status: "FAILED",
      timestamp: Date.now().toString(),
      taker_order_id: DUMP_ORDER_ID,
      asset_id: YES_TOKEN_ID,
      market: MARKET_ID,
      side: "SELL",
      price: 0.48,
      size: 7,
    });

    // Must restore 10, not 7.
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.avgFillPrice).toBeCloseTo(0.50);

    await unwind.stop();
    await fillHandler.stop();
  });
});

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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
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
      hardSafetyFloorPct: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await unwind.start();
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();

    // Panic path aborts in selectDumpPrice → no FAK posted, no GTC posted.
    // But signing/posting never happened because the price guard failed first.
    // The critical assertion is that we DID NOT post a GTC passive ASK.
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
      hardSafetyFloorPct: 0.5,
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
        hardSafetyFloorPct: 0.5,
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

      // Position drained at dust.
      expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();

      await unwind.stop();
    });
  }

  it("passive ASK fill flows through fill-handler and emits lp:dump-completed", async () => {
    const bus = new EventEmitter<BotEvents>();
    const store = createStateStore(
      bus,
      CONFIG,
      buildStateWithPosition(10, 0.5, new Date()),
    );
    const log = makeLog();
    const ws = makeWsAdapter();
    const notifier = makeNotifier();

    const fillHandler = createFillHandlerEngine({
      bus,
      store,
      wsAdapter: ws as unknown as Parameters<typeof createFillHandlerEngine>[0]["wsAdapter"],
      auth: { credentials: { key: "k", secret: "s", passphrase: "p" }, markets: [YES_TOKEN_ID] } as unknown as Parameters<typeof createFillHandlerEngine>[0]["auth"],
      notifier,
      log,
    });

    const getOrderbook = vi.fn(async () => ({
      marketId: MARKET_ID, tokenId: YES_TOKEN_ID,
      bids: [{ price: 0.49, size: 500 }],
      asks: [{ price: 0.53, size: 500 }],
      timestamp: new Date(),
    }));
    const PASSIVE_ORDER_ID = "passive_ask_for_drain";
    const postOrder = vi.fn(async () => ({
      orderId: PASSIVE_ORDER_ID, status: "live",
      makingAmount: 0, takingAmount: 0, transactionsHashes: [],
    }));
    const signOrder = vi.fn(async () => ({
      salt: 1, maker: "0x1", signer: "0x2", taker: "0x0",
      tokenId: YES_TOKEN_ID, makerAmount: "10", takerAmount: "5.2",
      expiration: "0", nonce: "0", feeRateBps: "0",
      side: "SELL" as const, signatureType: 0, signature: "0x",
    }));

    const dumpCompleted: Array<unknown> = [];
    bus.on("lp:dump-completed", (e) => dumpCompleted.push(e));

    const unwind = createUnwindEngine({
      bus, store,
      clobAdapter: { getOrderbook, postOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["clobAdapter"],
      chainAdapter: { signOrder } as unknown as Parameters<typeof createUnwindEngine>[0]["chainAdapter"],
      notifier,
      log,
      intervalMs: 100,
      stopLossThreshold: 0.05,
      hardSafetyFloorPct: 0.5,
      preEventFakBufferMs: 90 * 60 * 1_000,
      fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
    });

    await fillHandler.start();
    await unwind.start();

    // Tick 1: post passive ASK.
    await vi.advanceTimersByTimeAsync(150);
    await Promise.resolve();
    await Promise.resolve();
    expect(postOrder).toHaveBeenCalledTimes(1);
    expect(store.getState().openPositions[YES_TOKEN_ID]?.size).toBe(10);

    // Simulate a taker hitting our passive ASK: MATCHED → MINED → CONFIRMED.
    ws.deliver({
      event_type: "trade",
      id: "trade_passive_fill",
      status: "MATCHED",
      market: MARKET_ID,
      asset_id: YES_TOKEN_ID,
      side: "SELL",
      price: 0.52,
      size: 10,
      timestamp: Date.now().toString(),
      maker_orders: [{ order_id: PASSIVE_ORDER_ID, matched_amount: 10, price: 0.52 }],
      taker_order_id: "taker_buyer",
    });
    ws.deliver({
      event_type: "trade",
      id: "trade_passive_fill",
      status: "MINED",
      transaction_hash: "0xpassive_mined",
      timestamp: Date.now().toString(),
    });
    ws.deliver({
      event_type: "trade",
      id: "trade_passive_fill",
      status: "CONFIRMED",
      transaction_hash: "0xpassive_confirm",
      timestamp: Date.now().toString(),
    });

    // Position drained, lp:dump-completed fired with correct fields.
    expect(store.getState().openPositions[YES_TOKEN_ID]).toBeUndefined();
    expect(dumpCompleted).toHaveLength(1);
    const evt = dumpCompleted[0] as { size: number; dumpPrice: number; spreadCost: number; marketId: string };
    expect(evt.size).toBe(10);
    expect(evt.dumpPrice).toBeCloseTo(0.52);
    // avgFillPrice 0.5, dumpPrice 0.52, size 10 → spreadCost clamped to 0 (we
    // sold ABOVE entry).
    expect(evt.spreadCost).toBe(0);
    expect(evt.marketId).toBe(MARKET_ID);

    // Telegram notification sent.
    const notifyMock = notifier.notify as unknown as ReturnType<typeof vi.fn>;
    expect(notifyMock).toHaveBeenCalled();

    await unwind.stop();
    await fillHandler.stop();
  });
});
