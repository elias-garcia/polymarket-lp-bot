/**
 * Adapter-level tests for `fetchTrades24h` pagination.
 *
 * data-api.polymarket.com/trades has no time filter, sorts newest-first, and
 * caps `offset` at 10_000. The adapter walks the endpoint in 1000-sized pages
 * and must stop as soon as any of:
 *   1. the oldest trade in a page falls outside the 24h window, OR
 *   2. a page returns fewer than `TRADES_PAGE_SIZE` records (end of history), OR
 *   3. we'd advance `offset` past 10_000.
 *
 * First-page failures return `undefined` (data unavailable); later-page
 * failures return whatever was collected (partial coverage).
 */

import { describe, it, expect, vi } from "vitest";
import { fetchTrades24h } from "../../src/adapters/http-rewards";

const NOW_SEC = 1_700_000_000;
const WINDOW_SEC = 86_400;
const PAGE_SIZE = 1000;

type ApiTrade = {
  asset: string;
  side: "BUY" | "SELL";
  size: number;
  price: number;
  timestamp: number;
};

function makeTrade(timestampSec: number, overrides: Partial<ApiTrade> = {}): ApiTrade {
  return {
    asset: "token_yes",
    side: "SELL",
    size: 100,
    price: 0.55,
    timestamp: timestampSec,
    ...overrides,
  };
}

function okJson(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  } as unknown as Response;
}

function err(status: number): Response {
  return {
    ok: false,
    status,
    statusText: "err",
    json: async () => ({}),
  } as unknown as Response;
}

/**
 * Build a fetch mock that returns successive pages in order. Each call pops
 * the next response from the queue and records the URL that was called.
 */
function buildFetchMock(pages: Array<Response | Error>) {
  const calls: string[] = [];
  const queue = [...pages];
  const impl = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    calls.push(typeof input === "string" ? input : input.toString());
    const next = queue.shift();
    if (next === undefined) throw new Error("fetch mock exhausted");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("fetchTrades24h — pagination state machine", () => {
  it("returns a single page and stops when the batch is short (< PAGE_SIZE)", async () => {
    const trades = [
      makeTrade(NOW_SEC - 3600),   // 1h ago
      makeTrade(NOW_SEC - 7200),   // 2h ago
      makeTrade(NOW_SEC - 10_800), // 3h ago
    ];
    const { impl, calls } = buildFetchMock([okJson(trades)]);

    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });

    expect(out).toHaveLength(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("offset=0");
    expect(calls[0]).toContain("limit=1000");
  });

  it("stops early when the oldest trade in a page falls outside the 24h window", async () => {
    // First page: 1000 trades, oldest one JUST outside the window.
    const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) =>
      makeTrade(NOW_SEC - i * 90), // 90s apart → oldest ~25h back
    );
    const { impl, calls } = buildFetchMock([okJson(fullPage)]);

    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });

    // Only trades inside the 24h window are kept; the pre-cutoff tail is dropped.
    expect(out!.every((t) => t.timestampSec >= NOW_SEC - WINDOW_SEC)).toBe(true);
    expect(out!.length).toBeLessThan(PAGE_SIZE);
    // Only one fetch — the oldest-in-batch < cutoff branch triggered the early stop.
    expect(calls).toHaveLength(1);
  });

  it("walks multiple full pages when all trades remain inside the window", async () => {
    // Two full pages of 1000, all recent; third page short → end-of-history stop.
    const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => makeTrade(NOW_SEC - i * 10));
    const page2 = Array.from({ length: PAGE_SIZE }, (_, i) =>
      makeTrade(NOW_SEC - PAGE_SIZE * 10 - i * 10),
    );
    const page3 = [makeTrade(NOW_SEC - 2 * PAGE_SIZE * 10 - 10)]; // short → stop
    const { impl, calls } = buildFetchMock([okJson(page1), okJson(page2), okJson(page3)]);

    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });

    expect(out).toHaveLength(PAGE_SIZE + PAGE_SIZE + 1);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("offset=0");
    expect(calls[1]).toContain("offset=1000");
    expect(calls[2]).toContain("offset=2000");
  });

  it("stops at the 10_000 offset cap even when pages are still full and fresh", async () => {
    // Every page: 1000 very-recent trades. Would keep going forever if uncapped.
    const makeFreshPage = () =>
      Array.from({ length: PAGE_SIZE }, () => makeTrade(NOW_SEC - 60));
    const pages = Array.from({ length: 20 }, () => okJson(makeFreshPage()));
    const { impl, calls } = buildFetchMock(pages);

    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });

    // Exactly 10 pages fetched (offsets 0, 1000, …, 9000), then stops.
    expect(calls).toHaveLength(10);
    expect(calls[calls.length - 1]).toContain("offset=9000");
    expect(out).toHaveLength(10 * PAGE_SIZE);
  });

  it("returns undefined when the FIRST page fails with non-OK status", async () => {
    const { impl } = buildFetchMock([err(502)]);
    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });
    expect(out).toBeUndefined();
  });

  it("returns undefined when the FIRST page throws (network error)", async () => {
    const { impl } = buildFetchMock([new Error("ECONNRESET")]);
    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });
    expect(out).toBeUndefined();
  });

  it("returns undefined when the FIRST page response is not an array", async () => {
    const { impl } = buildFetchMock([okJson({ not: "an array" })]);
    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });
    expect(out).toBeUndefined();
  });

  it("returns the already-collected partial when a LATER page fails (degraded coverage)", async () => {
    const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => makeTrade(NOW_SEC - i * 10));
    const { impl, calls } = buildFetchMock([okJson(page1), err(500)]);

    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });

    expect(out).toHaveLength(PAGE_SIZE);
    expect(calls).toHaveLength(2);
  });

  it("drops malformed per-trade records but keeps the rest of the batch", async () => {
    const mixed = [
      makeTrade(NOW_SEC - 60),
      { asset: 42, side: "SELL", size: 1, price: 1, timestamp: NOW_SEC }, // bad asset type
      { asset: "t", side: "HOLD", size: 1, price: 1, timestamp: NOW_SEC }, // bad side
      { asset: "t", side: "BUY", size: "nope", price: 1, timestamp: NOW_SEC }, // bad size
      makeTrade(NOW_SEC - 120),
    ];
    const { impl } = buildFetchMock([okJson(mixed)]);
    const out = await fetchTrades24h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC });

    expect(out).toHaveLength(2);
    expect(out!.map((t) => t.timestampSec).sort()).toEqual([NOW_SEC - 120, NOW_SEC - 60]);
  });

  it("url-encodes the conditionId", async () => {
    const { impl, calls } = buildFetchMock([okJson([])]);
    await fetchTrades24h("0xabc&weird?id=1", { fetchImpl: impl, nowSec: NOW_SEC });
    expect(calls[0]).toContain("market=0xabc%26weird%3Fid%3D1");
  });
});
