/**
 * End-to-end integration test for the fill → unwind flow.
 *
 * Exercises the full pipeline wired on top of the real state store:
 *   1. Fill-handler receives a WS trade message for our LP BUY → emits
 *      order:filled + market:phase-changed → FILL_TRIPPED + position:opened.
 *   2. State reducer grows state.openPositions[tokenId].
 *   3. Unwind-engine tick reads openPositions, fetches the orderbook, calls
 *      selectDumpPrice, signs a FAK SELL, posts it, and emits position:dumped
 *      + lp:dump-completed when the response includes a settlement tx hash.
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
  initialCircuitBreakerState,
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
  bidVol24h: 5_000,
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
  lp: { maxDumpSlippage: 0.05 },
  unwind: { intervalMs: 100 },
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
        circuitBreaker: initialCircuitBreakerState(),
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
      maxDumpSlippage: 0.05,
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
    // MINED: same id triggers handleMined → tripAndRecord → position:opened.
    ws.deliver({
      event_type: "trade",
      id: "trade_int_1",
      status: "MINED",
      transaction_hash: "0xdeadbeef",
      timestamp: Date.now().toString(),
    });

    // Synchronously after the MINED event: openPositions grew by 10.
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

    // Happy path — notifier NOT called.
    expect(notify).not.toHaveBeenCalled();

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
      maxDumpSlippage: 0.05,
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
      status: "MINED",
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
      maxDumpSlippage: 0.05,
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
    // MINED confirms the fill on-chain → position opens in state.
    // The "no tx hash" under test is the *dump* response (postOrder returns
    // transactionsHashes: []) — that is what prevents the position from shrinking.
    ws.deliver({
      event_type: "trade",
      id: "trade_nohash_1",
      status: "MINED",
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
          circuitBreaker: initialCircuitBreakerState(),
          fillMetrics: initialFillMetrics(),
        },
        [MARKET_ID_2]: {
          ...initialMarketState(),
          phase: "ACTIVE",
          midpoint: 0.6, bestBid: 0.59, bestAsk: 0.61, tickSize: 0.01,
          circuitBreaker: initialCircuitBreakerState(),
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
      maxDumpSlippage: 0.05,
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
      // MINED confirms on-chain → position:opened → openPositions updated.
      ws.deliver({
        event_type: "trade",
        id: `trade_${orderId}`,
        status: "MINED",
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
      maxDumpSlippage: 0.1,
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
});
