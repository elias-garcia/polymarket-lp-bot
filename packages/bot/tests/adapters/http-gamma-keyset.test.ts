/**
 * Regression tests for the Gamma `/markets/keyset` migration.
 *
 * Polymarket's April 10, 2026 changelog deprecates GET /markets in favour of
 * GET /markets/keyset (cursor-based pagination, wrapped response). These
 * tests pin down the migration:
 *
 *   - URL hits `/markets/keyset` (never bare `/markets`)
 *   - Filter param is `condition_ids` (snake plural), not `conditionId`
 *   - Wrapped response shape `{ markets: [...], next_cursor }` parses correctly
 *   - `after_cursor` is sent on subsequent pages until next_cursor is omitted
 *   - The legacy bare-array shape is still tolerated as a defensive fallback
 *   - `active=true` filtering is applied in code (the new endpoint doesn't
 *     accept it as a query param)
 *   - `offset` is NEVER sent (the new endpoint rejects it with 422)
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { createHttpGammaAdapter } from "../../src/adapters/http-gamma";

const GAMMA_URL = "https://gamma-api.polymarket.com";

type FetchSpy = ReturnType<typeof vi.fn>;

function makeRawMarket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conditionId: "0xMARKET",
    question: "Will it rain?",
    slug: "will-it-rain",
    outcomes: ["Yes", "No"],
    outcomePrices: ["0.5", "0.5"],
    clobTokenIds: ["token_yes", "token_no"],
    active: true,
    closed: false,
    negRisk: false,
    volume24hr: 1000,
    liquidityNum: 500,
    spread: 0.02,
    bestBid: 0.49,
    bestAsk: 0.51,
    rewardsMinSize: 100,
    rewardsMaxSpread: 0.05,
    acceptingOrders: true,
    enableOrderBook: true,
    orderPriceMinTickSize: 0.01,
    orderMinSize: 5,
    ...overrides,
  };
}

let fetchSpy: FetchSpy;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("http-gamma: /markets/keyset migration", () => {
  describe("fetchMarkets", () => {
    it("calls /markets/keyset (not the deprecated /markets)", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ markets: [], next_cursor: undefined }), { status: 200 }),
      );
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      await adapter.fetchMarkets();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const calledUrl = String(fetchSpy.mock.calls[0]?.[0]);
      expect(calledUrl).toContain("/markets/keyset");
      expect(calledUrl).not.toMatch(/\/markets\?/);
    });

    it("never sends `offset` (rejected by keyset endpoint)", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ markets: [] }), { status: 200 }),
      );
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      await adapter.fetchMarkets();

      const calledUrl = String(fetchSpy.mock.calls[0]?.[0]);
      expect(calledUrl).not.toMatch(/[?&]offset=/);
    });

    it("parses the wrapped { markets, next_cursor } response shape", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ markets: [makeRawMarket()], next_cursor: undefined }), { status: 200 }),
      );
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });

      const result = await adapter.fetchMarkets();
      expect(result.markets).toHaveLength(1);
      expect(result.markets[0]?.conditionId).toBe("0xMARKET");
    });

    it("paginates with after_cursor until next_cursor is omitted", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ markets: [makeRawMarket({ conditionId: "0xA" })], next_cursor: "CURSOR_1" }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ markets: [makeRawMarket({ conditionId: "0xB" })] /* no next_cursor */ }),
            { status: 200 },
          ),
        );

      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      const result = await adapter.fetchMarkets();

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const firstUrl = String(fetchSpy.mock.calls[0]?.[0]);
      const secondUrl = String(fetchSpy.mock.calls[1]?.[0]);

      expect(firstUrl).not.toMatch(/after_cursor/);
      expect(secondUrl).toContain("after_cursor=CURSOR_1");

      expect(result.markets.map((m) => m.conditionId)).toEqual(["0xA", "0xB"]);
    });

    it("filters out inactive markets in code (active param not supported by keyset)", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            markets: [
              makeRawMarket({ conditionId: "0xLIVE", active: true }),
              makeRawMarket({ conditionId: "0xDEAD", active: false }),
            ],
          }),
          { status: 200 },
        ),
      );

      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      const result = await adapter.fetchMarkets();
      expect(result.markets.map((m) => m.conditionId)).toEqual(["0xLIVE"]);
    });

    it("tolerates a bare-array response (defensive fallback during deprecation window)", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify([makeRawMarket()]), { status: 200 }),
      );
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      const result = await adapter.fetchMarkets();
      expect(result.markets).toHaveLength(1);
    });
  });

  describe("fetchVolume", () => {
    it("calls /markets/keyset with `condition_ids` (snake plural), not `conditionId`", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ markets: [] }), { status: 200 }),
      );
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      await adapter.fetchVolume(["0xA", "0xB"]);

      const calledUrl = String(fetchSpy.mock.calls[0]?.[0]);
      expect(calledUrl).toContain("/markets/keyset");
      expect(calledUrl).toContain("condition_ids=0xA");
      expect(calledUrl).toContain("condition_ids=0xB");
      expect(calledUrl).not.toMatch(/[?&]conditionId=/);
    });

    it("returns volume map from the wrapped response", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            markets: [
              makeRawMarket({ conditionId: "0xA", volume24hr: 1234 }),
              makeRawMarket({ conditionId: "0xB", volume24hr: 5678 }),
            ],
          }),
          { status: 200 },
        ),
      );
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      const result = await adapter.fetchVolume(["0xA", "0xB"]);

      expect(result.get("0xA")).toBe(1234);
      expect(result.get("0xB")).toBe(5678);
    });

    it("returns an empty map (no fetch) when given an empty list", async () => {
      const adapter = createHttpGammaAdapter({ gammaUrl: GAMMA_URL });
      const result = await adapter.fetchVolume([]);
      expect(result.size).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
