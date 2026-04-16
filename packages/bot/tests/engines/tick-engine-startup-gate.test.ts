/**
 * Regression tests for the tick-engine startup gate.
 *
 * Risk: at boot the tick engine iterates `state.marketConfigs`, which is
 * hydrated from the DB — the persisted set from the last run. Some of those
 * markets may no longer be eligible. Even though the downstream lp-spread
 * and order-manager engines are gated on `markets:refreshed`, the tick
 * engine was still emitting `tick:spread` / `tick:risk` on every interval
 * from the moment it started. That made the bot look "busy" on stale
 * markets in logs and dashboard ticks.
 *
 * Fix: the tick engine also holds a `warmedUp` flag. Per-market tick
 * emissions are suppressed until the first `markets:refreshed` event
 * arrives. Portfolio-level + daily-reset work still runs every interval.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "eventemitter3";
import type { BotEvents, TickSpreadEvent, TickRiskEvent } from "../../src/domain/events";
import type { BotState, MarketState } from "../../src/domain/state";
import { initialMarketState, initialCircuitBreakerState, initialFillMetrics } from "../../src/domain/state";
import { createTickEngine } from "../../src/engines/tick-engine";
import type { Config } from "../../src/domain/config";

const MARKET_ID = "0xtick" as const;

function makeMarketState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    ...initialMarketState(),
    phase: "ACTIVE",
    midpoint: 0.5,
    tickSize: 0.01,
    circuitBreaker: initialCircuitBreakerState(),
    fillMetrics: initialFillMetrics(),
    ...overrides,
  };
}

function buildHarness() {
  const bus = new EventEmitter<BotEvents>();
  const botState: BotState = {
    markets: { [MARKET_ID]: makeMarketState() },
    marketConfigs: {
      [MARKET_ID]: { marketId: MARKET_ID } as unknown as BotState["marketConfigs"][string],
    },
    openPositions: {},
  };
  const store = {
    getState: vi.fn(() => botState),
  } as unknown as Parameters<typeof createTickEngine>[0]["store"];

  const log = {
    info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
    child: () => log,
  } as unknown as Parameters<typeof createTickEngine>[0]["log"];

  const config = { tickIntervalMs: 1_000 } as unknown as Config;
  const db = {} as unknown as Parameters<typeof createTickEngine>[0]["db"];

  const engine = createTickEngine({ bus, store, config, db, log });

  const spreadTicks: TickSpreadEvent[] = [];
  const riskTicks: TickRiskEvent[] = [];
  bus.on("tick:spread", (e) => spreadTicks.push(e));
  bus.on("tick:risk", (e) => riskTicks.push(e));

  return { bus, engine, spreadTicks, riskTicks };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("tick-engine: startup gate", () => {
  it("emits no per-market tick events before first markets:refreshed", async () => {
    const { engine, spreadTicks, riskTicks } = buildHarness();
    await engine.start();

    // Advance several tick intervals — nothing should be emitted for markets.
    await vi.advanceTimersByTimeAsync(5_000);

    expect(spreadTicks).toHaveLength(0);
    expect(riskTicks).toHaveLength(0);

    await engine.stop();
  });

  it("starts emitting per-market tick events after first markets:refreshed", async () => {
    const { bus, engine, spreadTicks, riskTicks } = buildHarness();
    await engine.start();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(spreadTicks).toHaveLength(0);

    // First scan completes — scanner announces the validated market set.
    bus.emit("markets:refreshed", { markets: {}, timestamp: new Date() });

    await vi.advanceTimersByTimeAsync(2_500);

    // At least two ticks should have fired for the market after warmup.
    expect(spreadTicks.length).toBeGreaterThanOrEqual(2);
    expect(riskTicks.length).toBeGreaterThanOrEqual(2);
    expect(spreadTicks[0]?.marketId).toBe(MARKET_ID);

    await engine.stop();
  });

  it("subsequent markets:refreshed events do not disturb the warmed-up state", async () => {
    const { bus, engine, spreadTicks } = buildHarness();
    await engine.start();

    bus.emit("markets:refreshed", { markets: {}, timestamp: new Date() });
    await vi.advanceTimersByTimeAsync(1_100);
    const afterFirst = spreadTicks.length;
    expect(afterFirst).toBeGreaterThanOrEqual(1);

    // A second refresh mid-run must not reset or double-emit.
    bus.emit("markets:refreshed", { markets: {}, timestamp: new Date() });
    await vi.advanceTimersByTimeAsync(1_100);

    expect(spreadTicks.length).toBeGreaterThanOrEqual(afterFirst + 1);

    await engine.stop();
  });
});
