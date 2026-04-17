import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { DryRunClobAdapter, SimulatedOrder } from "./adapters/dry-run-clob";
import type { DryRunChainAdapter } from "./adapters/dry-run-chain";
import type { TradeTapHandler } from "./adapters/dry-run-market-ws";

// ─── Dependencies ────────────────────────────────────────────────

export type FillSimulatorDeps = {
  dryRunClob: DryRunClobAdapter;
  dryRunChain: DryRunChainAdapter;
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  log: LogAdapter;
};

// ─── Factory ─────────────────────────────────────────────────────

/**
 * Simulates LP maker-order fills from live trade events, mirroring the
 * production fill-handler-engine.
 *
 * When a real trade occurs on the market (tapped from the WsClobMarketAdapter),
 * the simulator checks all pending simulated LP orders:
 *
 *   - A pending BUY fills if: trade.takerSide === "SELL" && trade.price <= order.price
 *   - A pending SELL fills if: trade.takerSide === "BUY" && trade.price >= order.price
 *
 * Fill size is capped at the trade's volume (liquidity cap). Partial fills
 * are supported. Queue-ahead depth is drained before our order starts filling.
 *
 * On each fill we emit the same events as the production fill-handler-engine:
 *   1. order:filled          → reducer updates activeOrders / metrics
 *   2. market:phase-changed  → FILL_TRIPPED (cancels all resting LP orders)
 *   3. market:fill-tripped   → order-manager cancels, reward-scanner frees slot
 *   4. position:opened       → reducer grows state.openPositions[tokenId]
 *
 * The dump is then driven by the real unwind-engine against the dry-run
 * clob adapter's FAK-aware postOrder — identical code path to production.
 *
 * Balance side-effects:
 *   - On BUY fill: USDC -= fillSize*price ; tokenBalance[tokenId] += fillSize
 *   - On SELL fill: USDC += fillSize*price ; tokenBalance[NO-token] += fillSize
 *     (only reached for resting SELLs — LP is BUY-only in steady state)
 *   - Dump balance adjustments are emitted on `position:dumped` by a
 *     subscriber in the dry-run bootstrap.
 */
export function createFillSimulator({
  dryRunClob,
  dryRunChain,
  bus,
  store,
  log,
}: FillSimulatorDeps): TradeTapHandler {
  return function processTrade(trade) {
    if (trade.size <= 0) {
      return;
    }

    let remainingTradeSize = trade.size;

    // Iterate over a snapshot of pending orders (map may mutate during iteration)
    const orders = [...dryRunClob.pendingOrders.values()];

    for (const order of orders) {
      if (remainingTradeSize <= 0) {
        break;
      }

      // Only match orders on the same token
      if (order.tokenId !== trade.tokenId) {
        continue;
      }

      if (!shouldFill(order, trade.price, trade.takerSide)) {
        continue;
      }

      // Queue-position model: trades at this price must drain the resting
      // depth ahead of us before our order can fill.
      if (order.queueAhead > 0) {
        const drained = Math.min(order.queueAhead, remainingTradeSize);
        order.queueAhead -= drained;
        remainingTradeSize -= drained;
        if (remainingTradeSize <= 0) {
          continue;
        }
      }

      const fillSize = Math.min(order.remainingSize, remainingTradeSize);
      remainingTradeSize -= fillSize;

      emitFillEvents(order, trade.marketId, fillSize);

      // Update the pending order (remove if fully filled)
      dryRunClob.applyFill(order.orderId, fillSize);
    }
  };

  /**
   * Emits the same four events as the production fill-handler-engine
   * (order:filled, market:phase-changed, market:fill-tripped, position:opened)
   * and adjusts virtual balances for the fill side.
   *
   * Does NOT dump — the real unwind-engine polls state.openPositions and
   * dumps via dryRunClob.postOrder (FAK path).
   */
  function emitFillEvents(
    order: SimulatedOrder,
    marketId: string,
    fillSize: number,
  ): void {
    const state = store.getState();
    const market = state.markets[marketId];
    const marketConfig = state.marketConfigs[marketId];

    if (market === undefined || marketConfig === undefined) {
      log.warn(
        { marketId, orderId: order.orderId },
        "[DRY-RUN] Simulated fill for unknown market — dropping",
      );
      return;
    }

    const now = new Date();

    // ── 1. order:filled ─────────────────────────────────────────
    bus.emit("order:filled", {
      orderId: order.orderId,
      marketId,
      tokenId: order.tokenId,
      side: order.side,
      price: order.price,
      filledSize: fillSize,
      transactionHash: "", // simulated fill — no real on-chain tx
      timestamp: now,
    });

    // ── Virtual balance adjustment for the fill side ───────────
    // BUY: spend USDC, acquire YES tokens.
    // SELL: receive USDC, acquire the complementary NO tokens.
    const usdcDelta =
      order.side === "BUY" ? -(fillSize * order.price) : fillSize * order.price;
    dryRunChain.adjustBalance(usdcDelta);

    if (order.side === "BUY") {
      dryRunChain.adjustTokenBalance(order.tokenId, fillSize);
    } else {
      const noTokenId =
        order.tokenId === marketConfig.yesTokenId
          ? marketConfig.noTokenId
          : marketConfig.yesTokenId;
      dryRunChain.adjustTokenBalance(noTokenId, fillSize);
    }

    log.info(
      {
        orderId: order.orderId,
        side: order.side,
        price: order.price,
        fillSize,
      },
      "[DRY-RUN] Simulated LP fill — tripping market, recording position",
    );

    // ── 2. market:phase-changed → FILL_TRIPPED ─────────────────
    // Only emit if not already tripped (additional partial fills on an
    // already-tripped market don't need to re-trip).
    if (market.phase !== "FILL_TRIPPED") {
      bus.emit("market:phase-changed", {
        marketId,
        oldPhase: market.phase,
        newPhase: "FILL_TRIPPED",
        reason: "fill_tripped",
        timestamp: now,
      });
      bus.emit("market:fill-tripped", {
        marketId,
        timestamp: now,
      });
    }

    // ── 3. position:opened ──────────────────────────────────────
    // Only BUY fills open/grow a position — the LP is BUY-only in steady
    // state, so SELL fills would only happen on a complementary resting
    // ask that flattened inventory (not an outcome we track here).
    if (order.side === "BUY") {
      bus.emit("position:opened", {
        marketId,
        tokenId: order.tokenId,
        negRisk: marketConfig.negRisk,
        makerFeeRate: marketConfig.makerFeeRate,
        tickSize: market.tickSize,
        minOrderSize: marketConfig.clobMinOrderSize,
        size: fillSize,
        price: order.price,
        timestamp: now,
      });
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────

function shouldFill(
  order: SimulatedOrder,
  tradePrice: number,
  takerSide: "BUY" | "SELL",
): boolean {
  if (order.side === "BUY") {
    // A buy order fills when a seller takes liquidity at or below our bid
    return takerSide === "SELL" && tradePrice <= order.price;
  }

  // A sell order fills when a buyer takes liquidity at or above our ask
  return takerSide === "BUY" && tradePrice >= order.price;
}
