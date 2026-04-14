import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { BotState, MarketState, LpFillMetrics } from "../domain/state";
import { initialMarketState } from "../domain/state";
import type { MarketId } from "../domain/market";
import type { OrderId, ActiveOrder } from "../domain/order";
import type { Config, LpMarketConfig } from "../domain/config";
import { calcVwap, calcUnrealizedPnl } from "../pure/inventory";

// ─── Factory Functions ────────────────────────────────────────────

/**
 * Re-export so other modules (reconciler) don't need to reach into domain.
 */
export { initialMarketState as createInitialMarketState };

export function createInitialState(): BotState {
  return {
    markets: {},
    marketConfigs: {},
    dailyStartingPnl: 0,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────

function getMarket(state: BotState, marketId: MarketId): MarketState {
  return state.markets[marketId] ?? initialMarketState();
}

function setMarket(state: BotState, marketId: MarketId, market: MarketState): BotState {
  return {
    ...state,
    markets: { ...state.markets, [marketId]: market },
  };
}

function removeOrder(
  orders: Record<OrderId, ActiveOrder>,
  orderId: OrderId,
): Record<OrderId, ActiveOrder> {
  const { [orderId]: _removed, ...rest } = orders;
  return rest;
}

// ─── Pure Reducers (one per event, fully typed, zero casts) ──────

/** A reducer that takes state + event payload + config and returns new state. */
export type Reducer<E extends keyof BotEvents> = (
  state: BotState,
  payload: BotEvents[E][0],
  config: Config,
) => BotState;

/**
 * order:filled reducer (LP version).
 *
 * Updates balances, cost basis, and fill metrics.
 * Does NOT track fill quality / EWMA spread (no A-S model).
 * Increments dailyFillCount so the circuit breaker can detect fill storms.
 */
export const reduceOrderFilled: Reducer<"order:filled"> = (state, payload, _config) => {
  const market = getMarket(state, payload.marketId);

  const isBuy = payload.side === "BUY";
  const newYes = isBuy ? market.yesBalance + payload.filledSize : market.yesBalance;
  const newNo = !isBuy ? market.noBalance + payload.filledSize : market.noBalance;
  const netExposure = newYes - newNo;

  const newAvgYesCost = isBuy
    ? calcVwap(market.avgYesCost, market.yesBalance, payload.price, payload.filledSize)
    : market.avgYesCost;
  const newAvgNoCost = !isBuy
    ? calcVwap(market.avgNoCost, market.noBalance, 1 - payload.price, payload.filledSize)
    : market.avgNoCost;

  // LP fill cost: positive means adverse (we bought above mid or sold below mid)
  const fillCost = isBuy
    ? payload.price - market.midpoint
    : market.midpoint - payload.price;

  // EWMA for avg fill cost (alpha = 0.2 — slow moving average)
  const alpha = 0.2;
  const newAvgFillCost =
    market.fillMetrics.avgFillCost === 0
      ? fillCost
      : market.fillMetrics.avgFillCost * (1 - alpha) + fillCost * alpha;

  const updatedFillMetrics: LpFillMetrics = {
    dailyFillCount: market.fillMetrics.dailyFillCount + 1,
    lastFillAt: payload.timestamp.getTime(),
    avgFillCost: newAvgFillCost,
    totalOrdersPlaced: market.fillMetrics.totalOrdersPlaced,
    totalOrdersFilled: market.fillMetrics.totalOrdersFilled + 1,
    totalPlacedSize: market.fillMetrics.totalPlacedSize,
    totalFilledSize: market.fillMetrics.totalFilledSize + payload.filledSize,
  };

  const updatedMarket: MarketState = {
    ...market,
    yesBalance: newYes,
    noBalance: newNo,
    netExposure,
    avgYesCost: newAvgYesCost,
    avgNoCost: newAvgNoCost,
    activeOrders: removeOrder(market.activeOrders, payload.orderId),
    unrealizedPnl: calcUnrealizedPnl(
      {
        yesBalance: newYes,
        noBalance: newNo,
        avgYesCost: newAvgYesCost,
        avgNoCost: newAvgNoCost,
      },
      market.midpoint,
    ),
    fillMetrics: updatedFillMetrics,
  };

  return setMarket(state, payload.marketId, updatedMarket);
};

/**
 * midpoint:updated reducer (LP version).
 *
 * Updates midpoint and unrealized P&L.
 * Does NOT update vol/kappa state (no A-S model).
 */
export const reduceMidpointUpdated: Reducer<"midpoint:updated"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);

  return setMarket(state, payload.marketId, {
    ...market,
    midpoint: payload.newPrice,
    // Preserve previous values when the event source doesn't provide them (e.g. last_trade_price fallback)
    bestBid: payload.bestBid > 0 ? payload.bestBid : market.bestBid,
    bestAsk: payload.bestAsk > 0 ? payload.bestAsk : market.bestAsk,
    unrealizedPnl: calcUnrealizedPnl(market, payload.newPrice),
  });
};

export const reduceTickSizeUpdated: Reducer<"tick-size:updated"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);
  return setMarket(state, payload.marketId, {
    ...market,
    tickSize: payload.newTickSize,
  });
};

export const reduceOrderPlaced: Reducer<"order:placed"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);
  return setMarket(state, payload.marketId, {
    ...market,
    activeOrders: {
      ...market.activeOrders,
      [payload.orderId]: {
        orderId: payload.orderId,
        marketId: payload.marketId,
        tokenId: payload.tokenId,
        side: payload.side,
        price: payload.price,
        size: payload.size,
        layer: payload.layer,
        placedAt: payload.timestamp,
      },
    },
    fillMetrics: {
      ...market.fillMetrics,
      totalOrdersPlaced: market.fillMetrics.totalOrdersPlaced + 1,
      totalPlacedSize: market.fillMetrics.totalPlacedSize + payload.size,
    },
  });
};

export const reduceOrderCancelled: Reducer<"order:cancelled"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);
  return setMarket(state, payload.marketId, {
    ...market,
    activeOrders: removeOrder(market.activeOrders, payload.orderId),
  });
};

export const reduceCircuitTripped: Reducer<"circuit:tripped"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);

  return setMarket(state, payload.marketId, {
    ...market,
    circuitBreaker: {
      tripped: true,
      hardTripped: payload.hard || market.circuitBreaker.hardTripped,
      reason: payload.reason,
      trippedAt: payload.timestamp,
    },
  });
};

export const reduceCircuitReset: Reducer<"circuit:reset"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);
  return setMarket(state, payload.marketId, {
    ...market,
    circuitBreaker: {
      tripped: false,
      hardTripped: false,
      reason: undefined,
      trippedAt: undefined,
    },
  });
};

/**
 * market:phase-changed reducer.
 *
 * Updates the market phase (ELIGIBLE → ACTIVE → DISABLED).
 */
export const reduceMarketPhaseChanged: Reducer<"market:phase-changed"> = (
  state,
  payload,
) => {
  const market = getMarket(state, payload.marketId);
  return setMarket(state, payload.marketId, {
    ...market,
    phase: payload.newPhase,
  });
};

/**
 * markets:refreshed reducer (LP version).
 *
 * Handles both:
 * - Initial population by the reward scanner (added markets)
 * - Hot-reload from DB on each tick
 *
 * Three cases for each market in the new config:
 *
 * 1. **Truly new** (never seen before): initialize from scratch with
 *    `initialMarketState()` (phase = ELIGIBLE, all counters zero).
 *
 * 2. **Re-added** (previously in state but in a terminal/inactive phase):
 *    Preserve P&L, fill metrics, and market data — but reset the phase to
 *    ELIGIBLE so the event-schedule engine can re-activate it.
 *
 *    Without this, a market that was rotated out (phase → DISABLED via
 *    `market:removed`) and then re-selected by the reward scanner would
 *    stay DISABLED forever: the event-schedule engine ignores DISABLED
 *    markets, so no `market:phase-changed` → ACTIVE fires, and the
 *    lp-spread engine never calculates a spread for it.
 *
 * 3. **Already active** (phase ELIGIBLE or ACTIVE): leave completely alone —
 *    the market is already being quoted correctly.
 */
export const reduceMarketsRefreshed: Reducer<"markets:refreshed"> = (state, payload) => {
  let markets = state.markets;
  let hasChanges = false;

  for (const marketId of Object.keys(payload.markets)) {
    const existing = markets[marketId];

    if (existing === undefined) {
      // Case 1: brand-new market — initialize from scratch
      if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
      markets[marketId] = initialMarketState();
    } else if (existing.phase === "FILL_TRIPPED") {
      // Case 2: scanner tried to re-add a fill-tripped market — block it.
      // FILL_TRIPPED is permanent for the session; remove it from the incoming
      // config map so it doesn't appear as active. The scanner should have
      // filtered these out, but this is a safety net.
      if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
      // Don't touch markets[marketId] — keep FILL_TRIPPED state intact.
      // We'll strip it from marketConfigs below by not including it.
    } else if (existing.phase === "DISABLED") {
      // Case 3: re-added market — reset to ELIGIBLE, preserve everything else
      if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
      markets[marketId] = { ...existing, phase: "ELIGIBLE" };
    }
    // Case 4: ELIGIBLE or ACTIVE — leave as-is
  }

  // Strip any FILL_TRIPPED markets from the incoming config map — the scanner
  // should already filter them, but this is a belt-and-suspenders guard.
  const safeConfigs: Record<string, LpMarketConfig> = {};
  for (const [id, cfg] of Object.entries(payload.markets)) {
    if (markets[id]?.phase !== "FILL_TRIPPED") {
      safeConfigs[id] = cfg as LpMarketConfig;
    }
  }

  return {
    ...state,
    markets,
    marketConfigs: safeConfigs,
  };
};

/**
 * market:removed reducer.
 *
 * Immediately removes the market from marketConfigs (so the tick engine stops
 * ticking it) and sets its phase to DISABLED (so the circuit-breaker, spread
 * engine, and event-schedule engine stop acting on it).
 *
 * The market is kept in state.markets so historical P&L is preserved.
 */
export const reduceMarketRemoved: Reducer<"market:removed"> = (state, payload) => {
  const { [payload.marketId]: _removed, ...remainingConfigs } = state.marketConfigs;

  const market = state.markets[payload.marketId];
  if (market === undefined) {
    return { ...state, marketConfigs: remainingConfigs };
  }

  // FILL_TRIPPED is a permanent terminal phase — never downgrade it to DISABLED.
  // This guards against a concurrent scanner poll that finished after the fill
  // arrived: it may emit market:removed for this market (saw it as active when
  // the scan started) and we must not let that overwrite the FILL_TRIPPED state,
  // which would make the scanner eligible to re-add the market next poll.
  if (market.phase === "FILL_TRIPPED") {
    return { ...state, marketConfigs: remainingConfigs };
  }

  return {
    ...state,
    marketConfigs: remainingConfigs,
    markets: {
      ...state.markets,
      [payload.marketId]: { ...market, phase: "DISABLED" },
    },
  };
};

/**
 * market:fill-tripped reducer.
 *
 * A maker LP order was filled — the market is permanently excluded from quoting
 * for the rest of this session. Sets the phase to FILL_TRIPPED so every
 * downstream gate (reconcileOrders, tick reconcile, spread engine) blocks
 * further activity automatically.
 *
 * Unlike DISABLED, the scanner will never re-add a FILL_TRIPPED market.
 *
 * NOTE: marketConfig is intentionally kept in state (not removed). Simultaneous
 * partial fills for the same LP order arrive as separate WS trade events within
 * milliseconds of each other. The first fill trips the market; subsequent fills
 * must still be able to look up yesTokenId/negRisk/makerFeeRate to execute their
 * own dump. Keeping the config in state is the simplest way to provide that.
 * Downstream consumers gate on market.phase === "FILL_TRIPPED", not on config
 * presence, so leaving the config does not re-enable quoting.
 */
export const reduceMarketFillTripped: Reducer<"market:fill-tripped"> = (state, payload) => {
  const market = state.markets[payload.marketId];
  if (market === undefined) {
    return state;
  }

  return {
    ...state,
    markets: {
      ...state.markets,
      [payload.marketId]: { ...market, phase: "FILL_TRIPPED" },
    },
  };
};

/**
 * lp:dump-completed reducer.
 *
 * After a dump the position is flat — zero out token balances, cost basis,
 * and unrealized P&L. Deduct the spread cost from realizedPnl so P&L
 * accurately reflects the cost of the dump & reset strategy.
 *
 * This applies to both production and dry-run modes.
 */
export const reduceLpDumpCompleted: Reducer<"lp:dump-completed"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);

  return setMarket(state, payload.marketId, {
    ...market,
    // Position is flat after the dump
    yesBalance: 0,
    noBalance: 0,
    netExposure: 0,
    avgYesCost: 0,
    avgNoCost: 0,
    unrealizedPnl: 0,
    // Spread cost is a realized loss
    realizedPnl: market.realizedPnl - payload.spreadCost,
  });
};

/**
 * Sum (realizedPnl + unrealizedPnl) across all markets.
 */
export function sumMarketPnl(state: BotState): number {
  let total = 0;
  for (const market of Object.values(state.markets)) {
    total += market.realizedPnl + market.unrealizedPnl;
  }
  return total;
}

export const reduceDailyReset: Reducer<"daily:reset"> = (state) => {
  // Reset daily fill counts for all markets
  const markets: Record<MarketId, MarketState> = {};
  for (const [marketId, market] of Object.entries(state.markets)) {
    markets[marketId] = {
      ...market,
      fillMetrics: {
        ...market.fillMetrics,
        dailyFillCount: 0,
      },
    };
  }
  return {
    ...state,
    markets,
    dailyStartingPnl: sumMarketPnl(state),
  };
};

// ─── State Store ─────────────────────────────────────────────────

export type StateStore = {
  /** Read-only access to current state */
  getState(): BotState;
  /** Disconnect all listeners from the bus */
  destroy(): void;
};

/**
 * Events that should trigger a market snapshot after the reducer runs.
 */
const SNAPSHOT_TRIGGERS: Partial<
  Record<keyof BotEvents, "fill" | "dump" | "circuit_trip" | "circuit_reset" | "phase_change">
> = {
  "order:filled": "fill",
  "lp:dump-completed": "dump",
  "circuit:tripped": "circuit_trip",
  "circuit:reset": "circuit_reset",
  "market:phase-changed": "phase_change",
  "market:fill-tripped": "phase_change",
};

function extractMarketId(payload: unknown): string | null {
  if (typeof payload === "object" && payload !== null && "marketId" in payload) {
    return (payload as { marketId: string }).marketId;
  }
  return null;
}

/**
 * Creates the state store and wires all reducers to the event bus.
 */
export function createStateStore(
  bus: EventEmitter<BotEvents>,
  config: Config,
  initialState: BotState,
): StateStore {
  let currentState: BotState = initialState;
  const cleanup: Array<() => void> = [];

  function wire<E extends keyof BotEvents>(name: E, reducer: Reducer<E>): void {
    const trigger = SNAPSHOT_TRIGGERS[name];

    const handler = (payload: BotEvents[E][0]): void => {
      currentState = reducer(currentState, payload, config);

      if (trigger !== undefined) {
        const marketId = extractMarketId(payload);
        if (marketId !== null) {
          bus.emit("snapshot:market", {
            marketId,
            trigger,
            timestamp: new Date(),
          });
        }
      }
    };

    bus.on(name, handler);
    cleanup.push(() => {
      bus.off(name, handler);
    });
  }

  wire("order:filled", reduceOrderFilled);
  wire("midpoint:updated", reduceMidpointUpdated);
  wire("tick-size:updated", reduceTickSizeUpdated);
  wire("order:placed", reduceOrderPlaced);
  wire("order:cancelled", reduceOrderCancelled);
  wire("lp:dump-completed", reduceLpDumpCompleted);
  wire("market:phase-changed", reduceMarketPhaseChanged);
  wire("market:removed", reduceMarketRemoved);
  wire("market:fill-tripped", reduceMarketFillTripped);
  wire("circuit:tripped", reduceCircuitTripped);
  wire("circuit:reset", reduceCircuitReset);
  wire("daily:reset", reduceDailyReset);
  wire("markets:refreshed", reduceMarketsRefreshed);

  return {
    getState(): BotState {
      return currentState;
    },

    destroy(): void {
      for (const off of cleanup) {
        off();
      }
    },
  };
}
