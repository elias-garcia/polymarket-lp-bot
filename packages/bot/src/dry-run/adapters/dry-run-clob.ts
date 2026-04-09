import type { MarketId, TokenId } from "../../domain/market";
import type { OrderId } from "../../domain/order";
import type {
  HttpClobAdapter,
  PlaceOrderRequest,
  PlaceOrderResponse,
  CancelOrderResponse,
  CancelBatchResponse,
  OpenOrder,
  ClobMarket,
} from "../../adapters/http-clob";
import type { LogAdapter } from "../../domain/log";

// ─── Internal Types ──────────────────────────────────────────────

export type SimulatedOrder = {
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: "BUY" | "SELL";
  price: number;
  originalSize: number;
  remainingSize: number;
  createdAt: Date;
  /**
   * Estimated resting depth ahead of this order in the queue at placement time.
   * Incoming trades at this price level drain `queueAhead` first;
   * only when it reaches 0 does the simulated order start filling.
   */
  queueAhead: number;
};

// ─── Dependencies ────────────────────────────────────────────────

export type DryRunClobAdapterDeps = {
  real: HttpClobAdapter;
  log: LogAdapter;
};

// ─── Factory ─────────────────────────────────────────────────────

/**
 * Wraps a real HttpClobAdapter for dry-run mode.
 *
 * Read methods (getOrderbook, getMidpoint) delegate to the real adapter.
 * Mutation methods (postOrder, cancel*) are intercepted and tracked in memory.
 *
 * Exposes `pendingOrders` for the fill simulator to check against.
 */
export type DryRunClobAdapter = HttpClobAdapter & {
  /** Pending simulated orders, keyed by order ID. */
  readonly pendingOrders: ReadonlyMap<OrderId, SimulatedOrder>;

  /** Remove a filled order (or reduce its remaining size). Called by the fill simulator. */
  applyFill(orderId: OrderId, filledSize: number): void;
};

export function createDryRunClobAdapter({
  real,
  log,
}: DryRunClobAdapterDeps): DryRunClobAdapter {
  const pending = new Map<OrderId, SimulatedOrder>();

  // ─── Mutation methods (intercepted) ──────────────────────────

  async function postOrder(request: PlaceOrderRequest): Promise<PlaceOrderResponse> {
    const orderId = crypto.randomUUID();

    // Fetch current orderbook to estimate resting depth ahead of us.
    // BUY orders sit on the bid side; SELL orders sit on the ask side.
    let queueAhead = 0;
    try {
      const book = await real.getOrderbook(request.tokenId);
      const levels = request.side === "BUY" ? book.bids : book.asks;
      for (const level of levels) {
        if (
          (request.side === "BUY" && level.price >= request.price) ||
          (request.side === "SELL" && level.price <= request.price)
        ) {
          queueAhead += level.size;
        }
      }
    } catch {
      // If orderbook fetch fails, fall back to a conservative estimate
      // so we don't over-fill in the simulation.
      queueAhead = 100;
      log.warn(
        { tokenId: request.tokenId },
        "[DRY-RUN] Orderbook fetch failed — using conservative queueAhead estimate",
      );
    }

    pending.set(orderId, {
      orderId,
      marketId: "", // Will be set properly when we know the market
      tokenId: request.tokenId,
      side: request.side,
      price: request.price,
      originalSize: request.size,
      remainingSize: request.size,
      createdAt: new Date(),
      queueAhead,
    });

    log.info(
      {
        orderId,
        tokenId: request.tokenId,
        side: request.side,
        price: request.price,
        size: request.size,
        queueAhead: queueAhead.toFixed(1),
      },
      "[DRY-RUN] Would place order",
    );

    return { orderId, status: "LIVE" };
  }

  async function postOrders(
    requests: ReadonlyArray<PlaceOrderRequest>,
  ): Promise<ReadonlyArray<PlaceOrderResponse>> {
    const responses: PlaceOrderResponse[] = [];
    for (const request of requests) {
      responses.push(await postOrder(request));
    }
    return responses;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async function cancelOrder(orderId: OrderId): Promise<CancelOrderResponse> {
    const existed = pending.delete(orderId);
    log.info({ orderId, existed }, "[DRY-RUN] Would cancel order");
    return { orderId, cancelled: existed };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async function cancelOrders(
    orderIds: ReadonlyArray<OrderId>,
  ): Promise<CancelBatchResponse> {
    const cancelled: OrderId[] = [];
    const failed: OrderId[] = [];

    for (const id of orderIds) {
      if (pending.delete(id)) {
        cancelled.push(id);
      } else {
        failed.push(id);
      }
    }

    log.info(
      { cancelled: cancelled.length, failed: failed.length },
      "[DRY-RUN] Would cancel orders batch",
    );

    return { cancelled, failed };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async function cancelMarketOrders(
    _marketId: MarketId,
    tokenId: TokenId,
  ): Promise<CancelBatchResponse> {
    const cancelled: OrderId[] = [];

    for (const [id, order] of pending) {
      if (order.tokenId === tokenId) {
        pending.delete(id);
        cancelled.push(id);
      }
    }

    log.info(
      { tokenId, cancelled: cancelled.length },
      "[DRY-RUN] Would cancel market orders",
    );

    return { cancelled, failed: [] };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async function cancelAll(): Promise<CancelBatchResponse> {
    const cancelled = [...pending.keys()];
    pending.clear();
    log.info({ count: cancelled.length }, "[DRY-RUN] Would cancel all orders");
    return { cancelled, failed: [] };
  }

  // ─── Read methods (delegated) ─────────────────────────────────

  function getOpenOrders(): Promise<ReadonlyArray<OpenOrder>> {
    const orders: OpenOrder[] = [];
    for (const order of pending.values()) {
      orders.push({
        id: order.orderId,
        market: order.marketId,
        tokenId: order.tokenId,
        side: order.side,
        originalSize: order.originalSize,
        sizeMatched: order.originalSize - order.remainingSize,
        price: order.price,
        orderType: "GTC",
        createdAt: order.createdAt.getTime(),
      });
    }
    return Promise.resolve(orders);
  }

  // ─── Fill simulator support ───────────────────────────────────

  function applyFill(orderId: OrderId, filledSize: number): void {
    const order = pending.get(orderId);
    if (order === undefined) {
      return;
    }

    order.remainingSize -= filledSize;
    if (order.remainingSize <= 0) {
      pending.delete(orderId);
    }
  }

  return {
    credentials: real.credentials,
    postOrder,
    postOrders,
    cancelOrder,
    cancelOrders,
    cancelMarketOrders,
    cancelAll,
    getOrderbook: (tokenId) => real.getOrderbook(tokenId),
    getMidpoint: (tokenId) => real.getMidpoint(tokenId),
    getOpenOrders,
    getRecentTrades: () => Promise.resolve([]),
    // Delegate to real CLOB — dry-run doesn't need to stub these
    getMarket: (conditionId): Promise<ClobMarket | undefined> =>
      real.getMarket(conditionId),
    fetchUserEarnings: (date: string) => real.fetchUserEarnings(date),
    get pendingOrders() {
      return pending as ReadonlyMap<OrderId, SimulatedOrder>;
    },
    applyFill,
  };
}
