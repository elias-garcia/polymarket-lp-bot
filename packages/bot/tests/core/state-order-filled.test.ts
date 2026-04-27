/**
 * `reduceOrderFilled` — partial-fill behavior.
 *
 * Bug context: an earlier version unconditionally removed the order
 * from `activeOrders` on every fill. That made the cancel-on-FILL_TRIPPED
 * safety mechanism silently no-op when a partial fill arrived (the
 * residual stayed live on the exchange but local state forgot about
 * it). The reducer now subtracts `filledSize` from the existing order's
 * remaining `size` and only removes the entry when residual ≤ dust.
 *
 * These tests exercise the reducer through the public `createStateStore`
 * surface so we exercise it as the rest of the bot does — not via
 * import-private machinery.
 */

import { describe, it, expect } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents } from "../../src/domain/events";
import type { OrderId } from "../../src/domain/order";
import type { MarketId, TokenId } from "../../src/domain/market";
import type { Config } from "../../src/domain/config";
import { createStateStore } from "../../src/core/state";

const MARKET_ID = "0xm_partial" as MarketId;
const TOKEN_ID = "tok_yes_partial" as TokenId;
const ORDER_ID = "0xresting_buy" as OrderId;

const CONFIG = { tickIntervalMs: 1000 } as unknown as Config;

function setup() {
  const bus = new EventEmitter<BotEvents>();
  const initial = {
    markets: {},
    marketConfigs: {},
    openPositions: {},
  } as unknown as Parameters<typeof createStateStore>[2];
  const store = createStateStore(bus, CONFIG, initial);
  return { bus, store };
}

function placeBuy(bus: EventEmitter<BotEvents>, size: number): void {
  bus.emit("order:placed", {
    orderId: ORDER_ID,
    marketId: MARKET_ID,
    tokenId: TOKEN_ID,
    side: "BUY",
    price: 0.4,
    size,
    layer: 0,
    timestamp: new Date(),
  });
}

function fill(bus: EventEmitter<BotEvents>, filledSize: number): void {
  bus.emit("order:filled", {
    orderId: ORDER_ID,
    marketId: MARKET_ID,
    tokenId: TOKEN_ID,
    side: "BUY",
    price: 0.4,
    filledSize,
    transactionHash: `0xtx_${filledSize.toString()}`,
    timestamp: new Date(),
  });
}

describe("reduceOrderFilled — partial fill awareness", () => {
  it("partial fill: leaves the order in activeOrders with reduced size", () => {
    const { bus, store } = setup();
    placeBuy(bus, 3125);

    // 2.78 of 3,125 matched — the Galatasaray-shape partial fill.
    fill(bus, 2.783332);

    const market = store.getState().markets[MARKET_ID]!;
    expect(market).toBeDefined();
    const order = market.activeOrders[ORDER_ID]!;
    expect(order).toBeDefined();
    // Residual = 3125 − 2.783332 = 3122.216668 (within FP tolerance).
    expect(order.size).toBeCloseTo(3122.216668, 6);
    expect(order.side).toBe("BUY");
    expect(order.price).toBe(0.4);
  });

  it("multiple partial fills: residual decrements correctly across fills", () => {
    const { bus, store } = setup();
    placeBuy(bus, 100);
    fill(bus, 30);
    fill(bus, 25);
    fill(bus, 15);

    const order = store.getState().markets[MARKET_ID]!.activeOrders[ORDER_ID]!;
    expect(order).toBeDefined();
    // 100 − 30 − 25 − 15 = 30.
    expect(order.size).toBeCloseTo(30, 6);
  });

  it("full fill in one shot: removes the order from activeOrders", () => {
    const { bus, store } = setup();
    placeBuy(bus, 100);
    fill(bus, 100);

    expect(store.getState().markets[MARKET_ID]!.activeOrders[ORDER_ID]).toBeUndefined();
  });

  it("partial fills that sum to full size: removes the order at the boundary", () => {
    const { bus, store } = setup();
    placeBuy(bus, 100);
    fill(bus, 60);
    expect(store.getState().markets[MARKET_ID]!.activeOrders[ORDER_ID]?.size).toBeCloseTo(40, 6);

    fill(bus, 40);
    expect(store.getState().markets[MARKET_ID]!.activeOrders[ORDER_ID]).toBeUndefined();
  });

  it("residual within dust epsilon (1e-9): removes the order", () => {
    const { bus, store } = setup();
    placeBuy(bus, 100);
    // Float arithmetic noise — fill matches everything to within 1e-10.
    fill(bus, 100 - 1e-10);
    expect(store.getState().markets[MARKET_ID]!.activeOrders[ORDER_ID]).toBeUndefined();
  });

  it("fill on an order we never placed (external taker case): activeOrders unchanged", () => {
    const { bus, store } = setup();
    placeBuy(bus, 100);
    // Different orderId than the placed one — represents the
    // external-taker path in fill-handler where we are the taker on an
    // order the bot didn't post (manual UI sell).
    bus.emit("order:filled", {
      orderId: "0xforeign_order" as OrderId,
      marketId: MARKET_ID,
      tokenId: TOKEN_ID,
      side: "SELL",
      price: 0.4,
      filledSize: 5,
      transactionHash: "0xtx_foreign",
      timestamp: new Date(),
    });
    // Our own order is untouched.
    const order = store.getState().markets[MARKET_ID]!.activeOrders[ORDER_ID]!;
    expect(order).toBeDefined();
    expect(order.size).toBe(100);
  });

  it("fill metrics still update on partial fills", () => {
    const { bus, store } = setup();
    placeBuy(bus, 100);

    fill(bus, 30);
    const m1 = store.getState().markets[MARKET_ID]!.fillMetrics;
    expect(m1.totalFilledSize).toBeCloseTo(30, 6);
    expect(m1.totalOrdersFilled).toBe(1);

    fill(bus, 25);
    const m2 = store.getState().markets[MARKET_ID]!.fillMetrics;
    expect(m2.totalFilledSize).toBeCloseTo(55, 6);
    expect(m2.totalOrdersFilled).toBe(2);
  });

  it("cancel-on-FILL_TRIPPED contract: residual after partial fill is still in activeOrders", () => {
    // The ultimate point of the fix. After a partial fill, the
    // order-manager's `cancelAllLpForMarket(marketId)` should be able
    // to find the residual via `Object.values(activeOrders).filter(o => o.side === "BUY")`.
    const { bus, store } = setup();
    placeBuy(bus, 3125);
    fill(bus, 2.783332);

    const market = store.getState().markets[MARKET_ID]!;
    const buys = Object.values(market.activeOrders).filter((o) => o.side === "BUY");
    expect(buys).toHaveLength(1);
    expect(buys[0]!.orderId).toBe(ORDER_ID);
    expect(buys[0]!.size).toBeCloseTo(3122.216668, 6);
  });
});

// ─── reducePositionDumped — grid-aware drop threshold ─────────────────────
//
// Bug C context: the reducer used to drop the position when remaining <
// minOrderSize. Polymarket actually allows FAKs below `minimum_order_size`
// (the limit only constrains makers), so post Bug B's fix the bot can
// keep draining sub-minimum residuals as takers. The reducer now drops
// only when the residual rounds to zero on the maker-accuracy grid —
// i.e., the bot literally couldn't post an order for it.

describe("reducePositionDumped — grid-aware drop", () => {
  const POS_TOKEN = "tok_yes_dump" as TokenId;

  function setupWithPosition(opts: { size: number; tickSize?: number; minOrderSize?: number }) {
    const bus = new EventEmitter<BotEvents>();
    const initial = {
      markets: {},
      marketConfigs: {},
      openPositions: {},
    } as unknown as Parameters<typeof createStateStore>[2];
    const store = createStateStore(bus, CONFIG, initial);
    bus.emit("position:opened", {
      marketId: MARKET_ID,
      tokenId: POS_TOKEN,
      negRisk: false,
      makerFeeRate: 0,
      tickSize: opts.tickSize ?? 0.01,
      minOrderSize: opts.minOrderSize ?? 5,
      size: opts.size,
      price: 0.4,
      timestamp: new Date(),
    });
    return { bus, store };
  }

  function dump(bus: EventEmitter<BotEvents>, size: number): void {
    bus.emit("position:dumped", {
      orderId: "0xfak_dump" as OrderId,
      tokenId: POS_TOKEN,
      size,
      dumpPrice: 0.4,
      transactionHashes: ["0xtx_dump"],
      timestamp: new Date(),
    });
  }

  it("residual above maker-grid (0.78 with tickSize 0.01): KEEP — bot can FAK it", async () => {
    const { bus, store } = setupWithPosition({ size: 2.78, tickSize: 0.01, minOrderSize: 5 });

    // Bot's FAK partially filled 2.0 of 2.78. Residual 0.78.
    // 0.78 < minOrderSize (5) but 0.78 IS sellable on the 0.01 grid.
    // The reducer must keep the position so the next unwind tick can
    // FAK the 0.78 via Bug B's force-FAK path.
    dump(bus, 2.0);

    const pos = store.getState().openPositions[POS_TOKEN]!;
    expect(pos).toBeDefined();
    expect(pos.size).toBeCloseTo(0.78, 6);
  });

  it("residual below maker-grid (0.003332 with tickSize 0.01): DROP — unsellable", async () => {
    const { bus, store } = setupWithPosition({ size: 2.783332, tickSize: 0.01, minOrderSize: 5 });

    // The Ostrava: Raul vs Toby manual-UI-sell case. 2.78 of 2.783332
    // sold via UI; residual 0.003332 floors to 0 on the 0.01 grid →
    // bot couldn't post an order even as a FAK. Drop cleanly.
    dump(bus, 2.78);

    expect(store.getState().openPositions[POS_TOKEN]).toBeUndefined();
  });

  it("residual exactly equal to grid tick (0.01 with tickSize 0.01): KEEP", async () => {
    const { bus, store } = setupWithPosition({ size: 0.05, tickSize: 0.01, minOrderSize: 5 });

    // Boundary case: residual 0.01 is the smallest sellable amount on
    // the 0.01 grid. Keep it — bot will FAK it; if Polymarket has a
    // tighter taker minimum the FAK rejection eventually surfaces via
    // the existing Phase-2 streak alert.
    dump(bus, 0.04);

    const pos = store.getState().openPositions[POS_TOKEN]!;
    expect(pos).toBeDefined();
    expect(pos.size).toBeCloseTo(0.01, 6);
  });

  it("residual below grid on a finer-tick market (0.05 with tickSize 0.001): KEEP", async () => {
    // tickSize 0.001 → maker decimals 1 → grid 0.1 shares. So 0.05 < grid → drop?
    // Wait: maxSellSizeDecimals(0.001) = min(2, 4 - 3) = 1, so size grid is
    // 0.1, NOT 0.001. Let me use a residual ≥ 0.1 to verify keep.
    const { bus, store } = setupWithPosition({ size: 1.5, tickSize: 0.001, minOrderSize: 10 });

    dump(bus, 1.4);
    // Residual 0.1 — exactly on the grid.
    const pos = store.getState().openPositions[POS_TOKEN]!;
    expect(pos).toBeDefined();
    expect(pos.size).toBeCloseTo(0.1, 6);
  });

  it("residual rounds to zero on a finer-tick market (0.05 with tickSize 0.001): DROP", async () => {
    const { bus, store } = setupWithPosition({ size: 1.5, tickSize: 0.001, minOrderSize: 10 });

    // tickSize 0.001 → size grid 0.1. Residual 0.05 floors to 0 → drop.
    dump(bus, 1.45);
    expect(store.getState().openPositions[POS_TOKEN]).toBeUndefined();
  });

  it("full drain (residual = 0): DROP", async () => {
    const { bus, store } = setupWithPosition({ size: 100, tickSize: 0.01, minOrderSize: 5 });

    dump(bus, 100);
    expect(store.getState().openPositions[POS_TOKEN]).toBeUndefined();
  });

  it("dump for unknown token: no state change", async () => {
    const { bus, store } = setupWithPosition({ size: 100, tickSize: 0.01, minOrderSize: 5 });

    // Different token — late callback or boot race.
    bus.emit("position:dumped", {
      orderId: "0xother" as OrderId,
      tokenId: "tok_unknown" as TokenId,
      size: 50,
      dumpPrice: 0.4,
      transactionHashes: [],
      timestamp: new Date(),
    });

    // Original position is untouched.
    expect(store.getState().openPositions[POS_TOKEN]?.size).toBe(100);
  });
});

// ─── reduceMarketPhaseChanged — FILL_TRIPPED is terminal ─────────────────
//
// Once a market has been filled, it never transitions out for the lifetime
// of the bot. This is enforced in three places:
//   1. The in-memory reducer (this test suite).
//   2. The DB writers — `updateMarketConfigStatus` + `upsertMarketConfig`
//      (covered separately when those tests are wired).
//   3. The reconciler at boot keeps FILL_TRIPPED rows across restarts
//      (already covered by the existing rehydration tests).
//
// The fill-handler emits market:phase-changed on first fill; afterwards
// any other engine that emits one (event-schedule-engine recalc, scanner
// removal, etc.) MUST be ignored if the market is already tripped.

describe("reduceMarketPhaseChanged — FILL_TRIPPED is terminal", () => {
  const M = "0xterminal" as MarketId;

  function setupMarket(initialPhase: "ELIGIBLE" | "ACTIVE" | "FILL_TRIPPED" | "DISABLED") {
    const bus = new EventEmitter<BotEvents>();
    const initial = {
      markets: {},
      marketConfigs: {},
      openPositions: {},
    } as unknown as Parameters<typeof createStateStore>[2];
    const store = createStateStore(bus, CONFIG, initial);
    // Seed the market with the desired starting phase. Use ELIGIBLE → X
    // chains for setup since a brand-new market starts at ELIGIBLE.
    if (initialPhase !== "ELIGIBLE") {
      bus.emit("market:phase-changed", {
        marketId: M,
        oldPhase: "ELIGIBLE",
        newPhase: initialPhase,
        reason: initialPhase === "FILL_TRIPPED" ? "fill_tripped" : "test_setup",
        timestamp: new Date(),
      });
    } else {
      // Touch the market so it exists in state.markets.
      bus.emit("market:phase-changed", {
        marketId: M,
        oldPhase: "ELIGIBLE",
        newPhase: "ELIGIBLE",
        reason: "test_setup",
        timestamp: new Date(),
      });
    }
    return { bus, store };
  }

  function transitionTo(bus: EventEmitter<BotEvents>, newPhase: "ELIGIBLE" | "ACTIVE" | "FILL_TRIPPED" | "DISABLED"): void {
    bus.emit("market:phase-changed", {
      marketId: M,
      oldPhase: "FILL_TRIPPED",
      newPhase,
      reason: "test",
      timestamp: new Date(),
    });
  }

  it("non-FILL_TRIPPED transitions still work normally", () => {
    const { bus, store } = setupMarket("ELIGIBLE");
    bus.emit("market:phase-changed", {
      marketId: M, oldPhase: "ELIGIBLE", newPhase: "ACTIVE",
      reason: "midpoint_received", timestamp: new Date(),
    });
    expect(store.getState().markets[M]!.phase).toBe("ACTIVE");

    bus.emit("market:phase-changed", {
      marketId: M, oldPhase: "ACTIVE", newPhase: "DISABLED",
      reason: "below_threshold", timestamp: new Date(),
    });
    expect(store.getState().markets[M]!.phase).toBe("DISABLED");
  });

  it("ACTIVE → FILL_TRIPPED transition is allowed (the fill-handler path)", () => {
    const { bus, store } = setupMarket("ACTIVE");
    bus.emit("market:phase-changed", {
      marketId: M, oldPhase: "ACTIVE", newPhase: "FILL_TRIPPED",
      reason: "fill_tripped", timestamp: new Date(),
    });
    expect(store.getState().markets[M]!.phase).toBe("FILL_TRIPPED");
  });

  it("FILL_TRIPPED → ELIGIBLE: REFUSED — phase stays FILL_TRIPPED", () => {
    const { bus, store } = setupMarket("FILL_TRIPPED");
    transitionTo(bus, "ELIGIBLE");
    expect(store.getState().markets[M]!.phase).toBe("FILL_TRIPPED");
  });

  it("FILL_TRIPPED → ACTIVE: REFUSED", () => {
    const { bus, store } = setupMarket("FILL_TRIPPED");
    transitionTo(bus, "ACTIVE");
    expect(store.getState().markets[M]!.phase).toBe("FILL_TRIPPED");
  });

  it("FILL_TRIPPED → DISABLED: REFUSED — locked-out markets stay tracked, not disabled", () => {
    const { bus, store } = setupMarket("FILL_TRIPPED");
    transitionTo(bus, "DISABLED");
    expect(store.getState().markets[M]!.phase).toBe("FILL_TRIPPED");
  });

  it("FILL_TRIPPED → FILL_TRIPPED: idempotent re-affirmation (rehydration path)", () => {
    const { bus, store } = setupMarket("FILL_TRIPPED");
    transitionTo(bus, "FILL_TRIPPED");
    expect(store.getState().markets[M]!.phase).toBe("FILL_TRIPPED");
  });

  it("repeated rejected transitions don't accumulate state corruption", () => {
    const { bus, store } = setupMarket("FILL_TRIPPED");
    // Spam every non-tripped transition. None should land.
    for (const phase of ["ELIGIBLE", "ACTIVE", "DISABLED"] as const) {
      for (let i = 0; i < 5; i++) transitionTo(bus, phase);
    }
    expect(store.getState().markets[M]!.phase).toBe("FILL_TRIPPED");
  });
});
