/**
 * Regression tests for the dashboard cashflow-P&L helper.
 *
 * Imported across packages because the dashboard has no vitest config; the
 * helper is pure and has no Next.js / browser dependencies, so it runs fine
 * inside the bot's vitest suite.
 *
 * Bug being prevented:
 *   The previous 24h P&L formula was `sells − buys + inventoryValue`. When
 *   the bot held ~$5k of open YES/NO tokens, the mark-to-market term added
 *   ~$5k to the headline, so the dashboard showed +$3k while the wallet was
 *   actually down ~$2k. The new formula is pure cashflow per market.
 */

import { describe, it, expect } from "vitest";
import {
  computeCashflowPnl,
  type RawTradeActivity,
} from "../../../dashboard/src/lib/activity-pnl";

describe("dashboard activity-pnl: cashflow-only computation", () => {
  it("returns zero for an empty trade list", () => {
    const r = computeCashflowPnl([]);
    expect(r.totalPnl).toBe(0);
    expect(r.perMarket).toEqual({});
  });

  it("computes SELLs − BUYs per market and sums to total", () => {
    const trades: RawTradeActivity[] = [
      { side: "BUY",  usdcSize: 100, conditionId: "0xA" },
      { side: "SELL", usdcSize: 110, conditionId: "0xA" },   // +10 on A
      { side: "BUY",  usdcSize: 200, conditionId: "0xB" },
      { side: "SELL", usdcSize: 180, conditionId: "0xB" },   // -20 on B
    ];
    const r = computeCashflowPnl(trades);
    expect(r.perMarket).toEqual({ "0xA": 10, "0xB": -20 });
    expect(r.totalPnl).toBe(-10);
  });

  it("counts an open BUY (no matching SELL yet) at full negative cost", () => {
    // This is the key behavioural difference vs. mark-to-market: tokens we
    // still hold count as a loss until they're sold or resolved.
    const trades: RawTradeActivity[] = [
      { side: "BUY", usdcSize: 500, conditionId: "0xC" },
    ];
    const r = computeCashflowPnl(trades);
    expect(r.perMarket["0xC"]).toBe(-500);
    expect(r.totalPnl).toBe(-500);
  });

  it("buckets trades with empty conditionId under 'unknown' (visible to operator)", () => {
    const trades: RawTradeActivity[] = [
      { side: "SELL", usdcSize: 50, conditionId: "" },
      { side: "BUY",  usdcSize: 30, conditionId: "" },
    ];
    const r = computeCashflowPnl(trades);
    expect(r.perMarket["unknown"]).toBe(20);
    expect(r.totalPnl).toBe(20);
  });

  it("ignores trades with unknown side (defensive)", () => {
    const trades: RawTradeActivity[] = [
      { side: "MERGE", usdcSize: 100, conditionId: "0xD" },
      { side: "SELL",  usdcSize:  50, conditionId: "0xD" },
    ];
    const r = computeCashflowPnl(trades);
    expect(r.perMarket["0xD"]).toBe(50);
  });

  it("ignores zero / non-finite usdcSize", () => {
    const trades: RawTradeActivity[] = [
      { side: "SELL", usdcSize: 0,        conditionId: "0xE" },
      { side: "BUY",  usdcSize: Number.NaN, conditionId: "0xE" },
      { side: "SELL", usdcSize: 25,       conditionId: "0xE" },
    ];
    const r = computeCashflowPnl(trades);
    expect(r.perMarket["0xE"]).toBe(25);
    expect(r.totalPnl).toBe(25);
  });

  it("matches the user's reported scenario: removing inventory mark flips +$3k to ~−$2k", () => {
    // Sketch: bot bought $30k of tokens, sold $25k worth, currently holding
    // ~$5k of inventory. Old formula: 25 − 30 + 5(mark) = 0 (or +$3k with
    // favourable midpoints). New formula: 25 − 30 = −$5k. The sign and
    // direction of the change are the regression we're locking in.
    const trades: RawTradeActivity[] = [
      { side: "BUY",  usdcSize: 30_000, conditionId: "0xF" },
      { side: "SELL", usdcSize: 25_000, conditionId: "0xF" },
    ];
    const r = computeCashflowPnl(trades);
    expect(r.totalPnl).toBe(-5_000);
    expect(r.totalPnl).toBeLessThan(0);
  });
});
