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

/** Spread penalty applied to the midpoint when simulating an aggressive dump. */
const DUMP_SPREAD = 0.005;

// ─── Factory ─────────────────────────────────────────────────────

/**
 * Simulates order fills using the taker-side filter model, followed by an
 * immediate dump & reset — identical to the production fill-handler-engine.
 *
 * When a real trade occurs on the market (tapped from the WsClobMarketAdapter),
 * the simulator checks all pending simulated orders:
 *
 *   - A pending BUY fills if: trade.takerSide === "SELL" && trade.price <= order.price
 *   - A pending SELL fills if: trade.takerSide === "BUY" && trade.price >= order.price
 *
 * Fill size is capped at the trade's volume (liquidity cap).
 * Partial fills are supported.
 *
 * After each fill the simulator mirrors the production dump & discard flow:
 *   1. Emit market:removed(fill_tripped) — permanently discards the market, cancels orders
 *   2. Simulate the dump at midpoint ± spread
 *   3. Reverse token balances & adjust USDC for dump proceeds
 *   4. Emit lp:dump-completed so P&L accounting reflects the spread cost
 *   5. Trigger snapshot:market for persistence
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

      const fillTimestamp = new Date();

      // ── 1. Emit order:filled — reducers process synchronously ──
      bus.emit("order:filled", {
        orderId: order.orderId,
        marketId: trade.marketId,
        tokenId: order.tokenId,
        side: order.side,
        price: order.price,
        filledSize: fillSize,
        timestamp: fillTimestamp,
      });

      // Adjust virtual USDC balance: BUY spends, SELL receives
      const usdcDelta =
        order.side === "BUY" ? -(fillSize * order.price) : fillSize * order.price;
      dryRunChain.adjustBalance(usdcDelta);

      // Adjust virtual token balances:
      // BUY acquires YES tokens on this tokenId.
      // SELL acquires NO tokens — find the opposite tokenId from market config.
      const configs = store.getState().marketConfigs;
      const marketConfig = configs[trade.marketId];
      if (order.side === "BUY") {
        dryRunChain.adjustTokenBalance(order.tokenId, fillSize);
      } else if (marketConfig !== undefined) {
        const noTokenId =
          order.tokenId === marketConfig.yesTokenId
            ? marketConfig.noTokenId
            : marketConfig.yesTokenId;
        dryRunChain.adjustTokenBalance(noTokenId, fillSize);
      }

      // Update the pending order (remove if fully filled)
      dryRunClob.applyFill(order.orderId, fillSize);

      log.info(
        {
          orderId: order.orderId,
          side: order.side,
          price: order.price,
          fillSize,
          tradePrice: trade.price,
        },
        "[DRY-RUN] Simulated fill — initiating dump & reset",
      );

      // ── 2. Dump & Reset (mirrors production fill-handler-engine) ──
      simulateDump(trade.marketId, order, fillSize);
    }
  };

  /**
   * Simulates the production dump flow synchronously.
   *
   * In production the dump is an aggressive limit order posted to the CLOB.
   * Here we assume it fills instantly at midpoint ± DUMP_SPREAD, which is
   * the same pricing the production engine targets.
   */
  function simulateDump(
    marketId: string,
    filledOrder: SimulatedOrder,
    fillSize: number,
  ): void {
    const state = store.getState();
    const market = state.markets[marketId];
    const marketConfig = state.marketConfigs[marketId];

    if (market === undefined || marketConfig === undefined) {
      log.warn({ marketId }, "[DRY-RUN] Cannot dump — unknown market");
      return;
    }

    const dumpSide: "BUY" | "SELL" = filledOrder.side === "BUY" ? "SELL" : "BUY";
    const midpoint = market.midpoint;

    // Adverse selection cost estimate (same log as production)
    const fillCost = filledOrder.side === "BUY"
      ? filledOrder.price - midpoint
      : midpoint - filledOrder.price;

    log.info(
      {
        marketId,
        fillCost: fillCost.toFixed(4),
        midpoint: midpoint.toFixed(4),
        dumpSide,
        fillSize,
      },
      fillCost > 0
        ? "[DRY-RUN] Adverse fill — dumping position at market"
        : "[DRY-RUN] Favorable fill — dumping to stay flat",
    );

    // ── 2a. Permanently discard the market — cancels all resting LP orders ──
    // Mirrors the production fill-handler-engine: market:fill-tripped sets phase
    // to FILL_TRIPPED in state (blocks all future quoting) and triggers cancel-all
    // in the order manager.
    bus.emit("market:fill-tripped", {
      marketId,
      timestamp: new Date(),
    });

    // ── 2b. Simulate the dump execution at midpoint ± spread ──
    const dumpPrice = dumpSide === "SELL"
      ? Math.max(0.01, Math.round((midpoint - DUMP_SPREAD) * 1000) / 1000)
      : Math.min(0.99, Math.round((midpoint + DUMP_SPREAD) * 1000) / 1000);

    const spreadCost = Math.abs(filledOrder.price - dumpPrice);

    // Reverse the token balance acquired during the fill
    if (filledOrder.side === "BUY") {
      // Fill BUY acquired YES tokens → dump SELL releases them
      dryRunChain.adjustTokenBalance(filledOrder.tokenId, -fillSize);
    } else {
      // Fill SELL acquired NO tokens → dump BUY releases them
      const noTokenId =
        filledOrder.tokenId === marketConfig.yesTokenId
          ? marketConfig.noTokenId
          : marketConfig.yesTokenId;
      dryRunChain.adjustTokenBalance(noTokenId, -fillSize);
    }

    // Adjust USDC for dump proceeds (opposite of fill direction)
    const dumpUsdcDelta = dumpSide === "SELL"
      ? fillSize * dumpPrice   // selling tokens → receive USDC
      : -(fillSize * dumpPrice); // buying tokens → spend USDC
    dryRunChain.adjustBalance(dumpUsdcDelta);

    log.info(
      {
        marketId,
        dumpSide,
        dumpPrice: dumpPrice.toFixed(4),
        fillPrice: filledOrder.price.toFixed(4),
        spreadCost: spreadCost.toFixed(4),
        fillSize,
      },
      "[DRY-RUN] Dump simulated — market discarded, slot freed for scanner",
    );

    // ── 2c. Emit dump-completed ──
    // The reducer zeros balances & deducts spreadCost from realizedPnl.
    // The wired snapshot trigger auto-persists the updated state.
    // The spread engine re-posts symmetric orders.
    bus.emit("lp:dump-completed", {
      marketId,
      dumpPrice,
      size: fillSize,
      spreadCost,
      timestamp: new Date(),
    });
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
