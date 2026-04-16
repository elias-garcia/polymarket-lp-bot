import type { MarketId, TokenId } from "../../domain/market";
import type { OrderId } from "../../domain/order";
import type {
  HttpClobAdapter,
  PlaceOrderRequest,
  PlaceOrderResponse,
  CancelOrderResponse,
  CancelBatchResponse,
  OpenOrder,
} from "../../adapters/http-clob";
import type { LogAdapter } from "../../domain/log";
import type { DryRunChainAdapter } from "./dry-run-chain";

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
  /**
   * Dry-run chain — used to adjust virtual balances when a FAK order
   * simulates an immediate on-chain settlement (dump flow).
   */
  dryRunChain: DryRunChainAdapter;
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
  dryRunChain,
  log,
}: DryRunClobAdapterDeps): DryRunClobAdapter {
  const pending = new Map<OrderId, SimulatedOrder>();

  // ─── Mutation methods (intercepted) ──────────────────────────

  /**
   * Simulate a taker-style FAK/FOK order by walking live orderbook depth.
   *
   * LP bot currently only submits FAK SELLs (unwind-engine dumps). We still
   * support FAK BUY (walks asks) for completeness. FOK would require
   * full-or-nothing semantics — returned as unmatched if depth insufficient.
   *
   * Returns a response shaped exactly like the production CLOB: non-empty
   * `transactionsHashes` signals a real on-chain settlement, which is what
   * the unwind-engine requires before decrementing state.openPositions.
   */
  async function simulateImmediateOrder(
    request: PlaceOrderRequest,
    orderType: "FAK" | "FOK",
  ): Promise<PlaceOrderResponse> {
    const orderId = crypto.randomUUID();

    let bidsOrAsks: ReadonlyArray<{ price: number; size: number }>;
    try {
      const book = await real.getOrderbook(request.tokenId);
      // SELL consumes bids (highest first). BUY consumes asks (lowest first).
      bidsOrAsks = request.side === "SELL" ? book.bids : book.asks;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(
        { tokenId: request.tokenId, side: request.side, err: msg },
        "[DRY-RUN] Could not fetch orderbook for immediate order — treating as unmatched",
      );
      return {
        orderId,
        status: "unmatched",
        makingAmount: 0,
        takingAmount: 0,
        transactionsHashes: [],
      };
    }

    // Walk levels crossing our limit, accumulate matched size / notional.
    let remaining = request.size;
    let matchedSize = 0;
    let takingAmount = 0;

    for (const level of bidsOrAsks) {
      if (remaining <= 0) break;
      const crosses =
        request.side === "SELL"
          ? level.price >= request.price
          : level.price <= request.price;
      if (!crosses) break;

      const take = Math.min(level.size, remaining);
      matchedSize += take;
      takingAmount += take * level.price;
      remaining -= take;
    }

    if (orderType === "FOK" && matchedSize < request.size) {
      // FOK is all-or-nothing — abort as unmatched if book was thin.
      log.info(
        {
          orderId,
          tokenId: request.tokenId,
          requestedSize: request.size,
          availableSize: matchedSize,
        },
        "[DRY-RUN] FOK insufficient depth — returning unmatched",
      );
      return {
        orderId,
        status: "unmatched",
        makingAmount: 0,
        takingAmount: 0,
        transactionsHashes: [],
      };
    }

    if (matchedSize <= 0) {
      log.info(
        { orderId, tokenId: request.tokenId, side: request.side, price: request.price },
        "[DRY-RUN] Immediate order did not cross — no fill",
      );
      return {
        orderId,
        status: "unmatched",
        makingAmount: 0,
        takingAmount: 0,
        transactionsHashes: [],
      };
    }

    // ── Adjust virtual balances for the simulated settlement ──
    // SELL: release tokens, receive USDC.
    // BUY:  acquire tokens, spend USDC.
    if (request.side === "SELL") {
      dryRunChain.adjustTokenBalance(request.tokenId, -matchedSize);
      dryRunChain.adjustBalance(takingAmount);
    } else {
      dryRunChain.adjustTokenBalance(request.tokenId, matchedSize);
      dryRunChain.adjustBalance(-takingAmount);
    }

    // Synthetic tx hash — the unwind-engine requires a non-empty list to
    // treat the response as an on-chain settlement. Deterministic-ish hash
    // so log lines are easy to trace back to an order.
    const hash = `0xdryrun${orderId.replace(/-/g, "").slice(0, 56)}`;

    log.info(
      {
        orderId,
        tokenId: request.tokenId,
        side: request.side,
        orderType,
        requestedSize: request.size,
        matchedSize,
        avgFillPrice: (takingAmount / matchedSize).toFixed(4),
      },
      "[DRY-RUN] Immediate order simulated — on-chain settlement synthesized",
    );

    return {
      orderId,
      status: "matched",
      makingAmount: matchedSize,
      takingAmount,
      transactionsHashes: [hash],
    };
  }

  async function postOrder(request: PlaceOrderRequest): Promise<PlaceOrderResponse> {
    // FAK / FOK are taker-only immediate orders — don't rest, fill now.
    if (request.orderType === "FAK" || request.orderType === "FOK") {
      return simulateImmediateOrder(request, request.orderType);
    }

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

    return {
      orderId,
      status: "LIVE",
      makingAmount: 0,
      takingAmount: 0,
      transactionsHashes: [],
    };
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

   
  async function cancelOrder(orderId: OrderId): Promise<CancelOrderResponse> {
    const existed = pending.delete(orderId);
    log.info({ orderId, existed }, "[DRY-RUN] Would cancel order");
    return { orderId, cancelled: existed };
  }

   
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
    getMarket: (conditionId) => real.getMarket(conditionId),
    fetchUserEarnings: (date: string) => real.fetchUserEarnings(date),
    get pendingOrders() {
      return pending as ReadonlyMap<OrderId, SimulatedOrder>;
    },
    applyFill,
  };
}
