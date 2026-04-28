import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { BotState, MarketState, LpFillMetrics } from "../domain/state";
import { initialMarketState } from "../domain/state";
import type { MarketId } from "../domain/market";
import type { OrderId, ActiveOrder } from "../domain/order";
import type { Config, LpMarketConfig } from "../domain/config";
import type { OpenPosition } from "../domain/position";
import { floorDumpSize } from "../pure/dump";

/**
 * Per-position drop threshold lives in the maker-accuracy grid, not in
 * `minOrderSize`. Polymarket's `minimum_order_size` constrains MAKER
 * orders only — taker (FAK) orders accept any size down to the
 * exchange's amount-precision floor. So the unwind engine can keep
 * draining a sub-`minOrderSize` residual via FAK; the reducer must
 * keep that position tracked so the engine has something to act on.
 *
 * The actual unsellable threshold is "residual rounds to zero on the
 * exchange's amount-precision grid" — which is exactly what
 * `floorDumpSize(remaining, tickSize)` returns. When it floors to zero,
 * no FAK can be posted and there's nothing more the bot can do.
 *
 * Earlier versions dropped on `< minOrderSize`; that was correct under
 * the (wrong) assumption that FAKs require the maker minimum. After
 * the bot was demonstrated to FAK sub-minimum positions in production
 * via the Polymarket UI, the drop semantics moved to the grid floor.
 */

// ─── Factory Functions ────────────────────────────────────────────

/**
 * Re-export so other modules (reconciler) don't need to reach into domain.
 */
export { initialMarketState as createInitialMarketState };

export function createInitialState(): BotState {
  return {
    markets: {},
    marketConfigs: {},
    openPositions: {},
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
 * Decrements `activeOrders[orderId].size` by `filledSize` and updates
 * fill metrics. Only removes the entry when the residual drops to/below
 * dust — partial fills leave the order tracked at its reduced size so
 * downstream consumers (cancel-on-FILL_TRIPPED, periodic repost,
 * dashboard) see an accurate picture of what's actually live on the
 * exchange.
 *
 * Bug context: an earlier version called `removeOrder` unconditionally
 * on every fill, on the (wrong) assumption that every fill was a full
 * match and the market would trip immediately. Partial fills broke
 * this — the residual stayed live on the exchange but local state
 * forgot about it, so `cancelAllLpForMarket` on FILL_TRIPPED found
 * `activeOrders[..]` empty and silently no-op'd. The reducer is the
 * single source of truth here; if it lies, every downstream safety
 * check that reads from it is defeated.
 */
export const reduceOrderFilled: Reducer<"order:filled"> = (state, payload, _config) => {
  const market = getMarket(state, payload.marketId);

  const isBuy = payload.side === "BUY";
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

  // Partial-fill aware: subtract filledSize from the existing order's
  // remaining size. If the residual is below dust the order is fully
  // consumed — drop it. Otherwise keep it tracked at the reduced size.
  // The 1e-9 epsilon absorbs IEEE-754 noise that accumulates when an
  // order is matched in many small partial fills.
  const existing = market.activeOrders[payload.orderId];
  const newActiveOrders =
    existing === undefined
      ? // Order isn't in our local map — happens for external-taker
        // fills (case 3 in fill-handler) where we never placed an order
        // ourselves. Nothing to update here; activeOrders unchanged.
        market.activeOrders
      : existing.size - payload.filledSize > 1e-9
        ? {
            ...market.activeOrders,
            [payload.orderId]: {
              ...existing,
              size: existing.size - payload.filledSize,
            },
          }
        : removeOrder(market.activeOrders, payload.orderId);

  const updatedMarket: MarketState = {
    ...market,
    activeOrders: newActiveOrders,
    fillMetrics: updatedFillMetrics,
  };

  return setMarket(state, payload.marketId, updatedMarket);
};

/**
 * midpoint:updated reducer (LP version).
 *
 * Updates midpoint and best bid/ask. Does NOT update vol/kappa state (no A-S model).
 */
export const reduceMidpointUpdated: Reducer<"midpoint:updated"> = (state, payload) => {
  const market = getMarket(state, payload.marketId);

  return setMarket(state, payload.marketId, {
    ...market,
    midpoint: payload.newPrice,
    // Preserve previous values when the event source doesn't provide them (e.g. last_trade_price fallback)
    bestBid: payload.bestBid > 0 ? payload.bestBid : market.bestBid,
    bestAsk: payload.bestAsk > 0 ? payload.bestAsk : market.bestAsk,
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

/**
 * market:phase-changed reducer.
 *
 * Updates the market phase (ELIGIBLE → ACTIVE → DISABLED) — with one
 * structural exception: **FILL_TRIPPED is a terminal state**. Once a
 * market has been filled (event emitted by the fill-handler), it stays
 * locked out for the lifetime of the bot AND across restarts (the DB
 * persistence is enforced separately by `updateMarketConfigStatus` and
 * `upsertMarketConfig`). The bot never re-quotes a market that has
 * been filled — this prevents fill-then-refill churn loops, accepts
 * dust as cost-of-business, and keeps cross-restart behavior
 * consistent with operator expectations.
 *
 * The only allowed self-transition for FILL_TRIPPED is FILL_TRIPPED →
 * FILL_TRIPPED (idempotent re-affirmation, e.g., during rehydration).
 * Any attempt to transition OUT is silently dropped: returning the
 * unchanged state is safer than throwing because phase events fan out
 * from many sources (fill-handler, event-schedule, market:removed) and
 * a thrown reducer would crash the whole bus dispatch.
 */
export const reduceMarketPhaseChanged: Reducer<"market:phase-changed"> = (
  state,
  payload,
) => {
  const market = getMarket(state, payload.marketId);
  if (market.phase === "FILL_TRIPPED" && payload.newPhase !== "FILL_TRIPPED") {
    return state;
  }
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

  for (const [marketId, config] of Object.entries(payload.markets)) {
    const existing = markets[marketId];
    // The CLOB-fetched tickSize is authoritative — the WS `tick_size_change`
    // event only fires when the size changes, so a market that has always had
    // a non-default tick (e.g. 0.001) would stay at the 0.01 initialMarketState
    // default if we didn't correct it here on every scanner refresh.
    const correctTickSize = (config as LpMarketConfig).tickSize;

    if (existing === undefined) {
      // Case 1: brand-new market — initialize from scratch with correct tick
      if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
      markets[marketId] = { ...initialMarketState(), tickSize: correctTickSize };
    } else if (existing.phase === "FILL_TRIPPED") {
      // Case 2: scanner tried to re-add a fill-tripped market — block the
      // phase reset. FILL_TRIPPED is permanent for the session; the scanner
      // filters these out of its desired set, so in practice this branch
      // only runs in a race where the scanner captured state before the
      // trip. Keep the FILL_TRIPPED state intact.
      // The config itself IS allowed through — consumers gate on phase, and
      // keeping the config means late trade events / partial-fill dumps can
      // still resolve tokenId routing instead of logging UNKNOWN market.
      // Still correct the tick size in case it was wrong before the trip.
      if (existing.tickSize !== correctTickSize) {
        if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
        markets[marketId] = { ...existing, tickSize: correctTickSize };
      }
    } else if (existing.phase === "DISABLED") {
      // Case 3: re-added market — reset to ELIGIBLE, preserve everything else
      if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
      markets[marketId] = { ...existing, phase: "ELIGIBLE", tickSize: correctTickSize };
    } else if (existing.tickSize !== correctTickSize) {
      // Case 4: ELIGIBLE or ACTIVE with wrong tick size (e.g. stuck at 0.01
      // default because the market has always been 0.001) — correct it.
      if (!hasChanges) { markets = { ...markets }; hasChanges = true; }
      markets[marketId] = { ...existing, tickSize: correctTickSize };
    }
    // else: ELIGIBLE or ACTIVE with correct tick size — leave completely alone
  }

  return {
    ...state,
    markets,
    marketConfigs: payload.markets as Record<string, LpMarketConfig>,
  };
};

/**
 * market:removed reducer.
 *
 * Immediately removes the market from marketConfigs (so the tick engine stops
 * ticking it) and sets its phase to DISABLED (so the spread engine and
 * event-schedule engine stop acting on it).
 *
 * The market is kept in state.markets so historical P&L is preserved.
 */
export const reduceMarketRemoved: Reducer<"market:removed"> = (state, payload) => {
  const market = state.markets[payload.marketId];

  // FILL_TRIPPED is a permanent terminal phase — never downgrade it to DISABLED
  // and never strip its config. This guards against a concurrent scanner poll
  // that finished after the fill arrived: it may emit market:removed for this
  // market (saw it as active when the scan started) and we must not let that
  // overwrite the FILL_TRIPPED state. Keeping the config means late trade
  // events and partial-fill dumps can still resolve tokenId routing.
  if (market?.phase === "FILL_TRIPPED") {
    return state;
  }

  const { [payload.marketId]: _removed, ...remainingConfigs } = state.marketConfigs;

  if (market === undefined) {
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
 * The inventory-side state mutation (subtracting size from openPositions) is
 * handled by `reducePositionDumped`. This reducer is a pass-through kept only
 * so the snapshot trigger still fires for the event logger / notifier.
 */
export const reduceLpDumpCompleted: Reducer<"lp:dump-completed"> = (state, _payload) => state;

/**
 * position:opened reducer.
 *
 * Emitted by the fill-handler every time one of our resting BUY orders is
 * matched. Upserts into `openPositions`:
 *   - First fill on this tokenId → create a new entry.
 *   - Additional fill on the same tokenId → accumulate size, recompute a
 *     token-weighted average fill price, and bump `lastFilledAt`.
 *
 * Keyed by tokenId because that's globally unique across markets. The
 * unwind engine reads these entries and signs SELL FAKs to drain them.
 */
export const reducePositionOpened: Reducer<"position:opened"> = (state, payload) => {
  const existing = state.openPositions[payload.tokenId];

  let next: OpenPosition;
  if (existing === undefined) {
    next = {
      marketId: payload.marketId,
      tokenId: payload.tokenId,
      negRisk: payload.negRisk,
      makerFeeRate: payload.makerFeeRate,
      tickSize: payload.tickSize,
      minOrderSize: payload.minOrderSize,
      size: payload.size,
      avgFillPrice: payload.price,
      firstFilledAt: payload.timestamp,
      lastFilledAt: payload.timestamp,
    };
  } else {
    const newSize = existing.size + payload.size;
    // Weighted avg by token count — the cost basis for each token is the
    // price paid when that specific token was acquired.
    const weightedAvg =
      newSize > 0
        ? (existing.avgFillPrice * existing.size + payload.price * payload.size) / newSize
        : existing.avgFillPrice;
    next = {
      ...existing,
      size: newSize,
      avgFillPrice: weightedAvg,
      lastFilledAt: payload.timestamp,
    };
  }

  return {
    ...state,
    openPositions: { ...state.openPositions, [payload.tokenId]: next },
  };
};

/**
 * position:dumped reducer.
 *
 * Emitted by the unwind engine when a FAK SELL actually matched. Subtracts
 * the matched size from the position. If the remaining size falls below the
 * dust threshold, the entry is removed entirely so the unwind engine stops
 * retrying — the residual is accepted as leftover.
 */
export const reducePositionDumped: Reducer<"position:dumped"> = (state, payload) => {
  const existing = state.openPositions[payload.tokenId];
  if (existing === undefined) {
    // Dump for a position we no longer track — likely a boot-time race or
    // a late callback for an already-drained position. No state change.
    return state;
  }

  const remaining = existing.size - payload.size;

  // Drop the entry only when the residual rounds to zero on the
  // exchange's amount-precision grid — i.e., the smallest order the
  // bot could possibly post is zero. Sub-`minOrderSize` residuals that
  // are still positive on the grid stay tracked; the unwind engine's
  // force-FAK path (Bug B) drains them as takers, and Polymarket
  // accepts FAKs below `minimum_order_size`.
  //
  // For the typical tickSize 0.01 (2-decimal size grid) this means a
  // residual ≥ 0.01 stays tracked; sub-grid dust (e.g., 0.003 from a
  // manual-UI 2-decimal-rounded sell) drops cleanly because the bot
  // couldn't have posted an order for it anyway.
  if (floorDumpSize(remaining, existing.tickSize) <= 0) {
    const { [payload.tokenId]: _drained, ...rest } = state.openPositions;
    return { ...state, openPositions: rest };
  }

  return {
    ...state,
    openPositions: {
      ...state.openPositions,
      [payload.tokenId]: { ...existing, size: remaining },
    },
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
  Record<keyof BotEvents, "fill" | "dump" | "phase_change">
> = {
  "order:filled": "fill",
  "lp:dump-completed": "dump",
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
  wire("markets:refreshed", reduceMarketsRefreshed);
  wire("position:opened", reducePositionOpened);
  wire("position:dumped", reducePositionDumped);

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
