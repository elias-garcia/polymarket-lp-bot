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
