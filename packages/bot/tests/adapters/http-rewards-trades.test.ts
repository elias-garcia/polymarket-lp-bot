/**
 * Adapter-level tests for `fetchTrades12h` pagination.
 *
 * data-api.polymarket.com/trades has no time filter, sorts newest-first, and
 * caps `offset` at 10_000. The adapter walks the endpoint in 1000-sized pages
 * and must stop as soon as any of:
 *   1. the oldest trade in a page falls outside the 12h window (→ complete), OR
 *   2. a page returns fewer than `TRADES_PAGE_SIZE` records (→ complete,
 *      end-of-history), OR
 *   3. we'd advance `offset` past 10_000 (→ INCOMPLETE — caller must reject).
 *
 * First-page failures return `undefined` (data unavailable); later-page
 * failures return `{ trades: partial, complete: false }` so the caller
 * treats the market as unverifiable rather than silently trusting a
 * partial window.
 */

import { describe, it, expect, vi } from "vitest";
import { fetchTrades12h } from "../../src/adapters/http-rewards";

const NOW_SEC = 1_700_000_000;
const WINDOW_SEC = 43_200;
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

describe("fetchTrades12h — pagination state machine", () => {
  it("returns complete=true and stops when the batch is short (< PAGE_SIZE)", async () => {
    const trades = [
      makeTrade(NOW_SEC - 3600),   // 1h ago
      makeTrade(NOW_SEC - 7200),   // 2h ago
      makeTrade(NOW_SEC - 10_800), // 3h ago
    ];
    const { impl, calls } = buildFetchMock([okJson(trades)]);

    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });

    expect(out).toBeDefined();
    expect(out!.trades).toHaveLength(3);
    expect(out!.complete).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("offset=0");
    expect(calls[0]).toContain("limit=1000");
  });

  it("stops early and reports complete=true when the oldest trade in a page falls outside the 12h window", async () => {
    // First page: 1000 trades, oldest one JUST outside the window.
    const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) =>
      makeTrade(NOW_SEC - i * 45), // 45s apart → oldest ~12.5h back
    );
    const { impl, calls } = buildFetchMock([okJson(fullPage)]);

    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });

    expect(out).toBeDefined();
    // Only trades inside the 12h window are kept; the pre-cutoff tail is dropped.
    expect(out!.trades.every((t) => t.timestampSec >= NOW_SEC - WINDOW_SEC)).toBe(true);
    expect(out!.trades.length).toBeLessThan(PAGE_SIZE);
    expect(out!.complete).toBe(true);
    // Only one fetch — the oldest-in-batch < cutoff branch triggered the early stop.
    expect(calls).toHaveLength(1);
  });

  it("walks multiple full pages and reports complete=true when history ends", async () => {
    // Two full pages of 1000, all recent; third page short → end-of-history stop.
    const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => makeTrade(NOW_SEC - i * 10));
    const page2 = Array.from({ length: PAGE_SIZE }, (_, i) =>
      makeTrade(NOW_SEC - PAGE_SIZE * 10 - i * 10),
    );
    const page3 = [makeTrade(NOW_SEC - 2 * PAGE_SIZE * 10 - 10)]; // short → stop
    const { impl, calls } = buildFetchMock([okJson(page1), okJson(page2), okJson(page3)]);

    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });

    expect(out).toBeDefined();
    expect(out!.trades).toHaveLength(PAGE_SIZE + PAGE_SIZE + 1);
    expect(out!.complete).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("offset=0");
    expect(calls[1]).toContain("offset=1000");
    expect(calls[2]).toContain("offset=2000");
  });

  it("returns complete=false when the 4_000 offset cap is hit with the window still unwalked", async () => {
    // Every page: 1000 very-recent trades. Would keep going forever if uncapped.
    // Because the oldest trade never crosses the cutoff, the loop exits via the
    // offset cap (TRADES_OFFSET_CAP = 4_000, last valid offset = 3_000) —
    // which is our signal that coverage is NOT complete.
    const makeFreshPage = () =>
      Array.from({ length: PAGE_SIZE }, () => makeTrade(NOW_SEC - 60));
    const pages = Array.from({ length: 20 }, () => okJson(makeFreshPage()));
    const { impl, calls } = buildFetchMock(pages);

    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });

    expect(out).toBeDefined();
    expect(out!.complete).toBe(false);
    // Exactly 4 pages fetched (offsets 0, 1000, 2000, 3000), then stops.
    expect(calls).toHaveLength(4);
    expect(calls[calls.length - 1]).toContain("offset=3000");
    expect(out!.trades).toHaveLength(4 * PAGE_SIZE);
  });

  it("returns undefined when the FIRST page fails with non-OK status", async () => {
    const { impl } = buildFetchMock([err(502)]);
    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });
    expect(out).toBeUndefined();
  });

  it("returns undefined when the FIRST page throws (network error)", async () => {
    const { impl } = buildFetchMock([new Error("ECONNRESET")]);
    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });
    expect(out).toBeUndefined();
  });

  it("returns undefined when the FIRST page response is not an array", async () => {
    const { impl } = buildFetchMock([okJson({ not: "an array" })]);
    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });
    expect(out).toBeUndefined();
  });

  it("returns complete=false when a LATER page fails (partial → unverifiable)", async () => {
    const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => makeTrade(NOW_SEC - i * 10));
    const { impl, calls } = buildFetchMock([okJson(page1), err(500)]);

    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });

    expect(out).toBeDefined();
    expect(out!.trades).toHaveLength(PAGE_SIZE);
    expect(out!.complete).toBe(false);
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
    const out = await fetchTrades12h("0xmarket", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });

    expect(out).toBeDefined();
    expect(out!.trades).toHaveLength(2);
    expect(out!.complete).toBe(true);
    expect(out!.trades.map((t) => t.timestampSec).sort()).toEqual([NOW_SEC - 120, NOW_SEC - 60]);
  });

  it("url-encodes the conditionId", async () => {
    const { impl, calls } = buildFetchMock([okJson([])]);
    await fetchTrades12h("0xabc&weird?id=1", { fetchImpl: impl, nowSec: NOW_SEC, retryMaxAttempts: 1 });
    expect(calls[0]).toContain("market=0xabc%26weird%3Fid%3D1");
  });
});

// Build a Response mock that includes a Retry-After header. Used by the
// retry tests to assert the header is honoured for 429 responses.
function errWithRetryAfter(status: number, retryAfterSec: number): Response {
  const headers = new Map<string, string>([["retry-after", retryAfterSec.toString()]]);
  return {
    ok: false,
    status,
    statusText: "err",
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    json: async () => ({}),
  } as unknown as Response;
}

// Same as err(), but with a headers.get shim so the retry helper doesn't
// throw when it probes for Retry-After. Existing err() mocks don't need
// this because retryMaxAttempts: 1 skips the header probe entirely.
function errWithHeaders(status: number): Response {
  return {
    ok: false,
    status,
    statusText: "err",
    headers: { get: () => null },
    json: async () => ({}),
  } as unknown as Response;
}

describe("fetchTrades12h — retry-on-transient", () => {
  it("retries on 429 and succeeds on the second attempt", async () => {
    const trades = [makeTrade(NOW_SEC - 60)];
    const { impl, calls } = buildFetchMock([errWithHeaders(429), okJson(trades)]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0, // skip real backoff
    });

    expect(out).toBeDefined();
    expect(out!.trades).toHaveLength(1);
    expect(out!.complete).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("retries on 5xx (502) and succeeds on the second attempt", async () => {
    const trades = [makeTrade(NOW_SEC - 60)];
    const { impl, calls } = buildFetchMock([errWithHeaders(502), okJson(trades)]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0,
    });

    expect(out).toBeDefined();
    expect(calls).toHaveLength(2);
  });

  it("retries on network error (fetch throws) and succeeds on the second attempt", async () => {
    const trades = [makeTrade(NOW_SEC - 60)];
    const { impl, calls } = buildFetchMock([new Error("ECONNRESET"), okJson(trades)]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0,
    });

    expect(out).toBeDefined();
    expect(calls).toHaveLength(2);
  });

  it("does NOT retry on 400 (non-retriable client error)", async () => {
    const { impl, calls } = buildFetchMock([errWithHeaders(400)]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0,
    });

    expect(out).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("does NOT retry on a 200 with a non-array body (not transient)", async () => {
    const { impl, calls } = buildFetchMock([okJson({ error: "bad shape" })]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0,
    });

    expect(out).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("exhausts all attempts when the endpoint is permanently unavailable", async () => {
    // 6 attempts default — queue 6 x 429s.
    const { impl, calls } = buildFetchMock([
      errWithHeaders(429),
      errWithHeaders(429),
      errWithHeaders(429),
      errWithHeaders(429),
      errWithHeaders(429),
      errWithHeaders(429),
    ]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0,
    });

    expect(out).toBeUndefined();
    expect(calls).toHaveLength(6);
  });

  it("honours Retry-After header on 429", async () => {
    // Retry-After: 0 seconds — no wait, retry immediately. This just
    // asserts the header is consumed without throwing. The exact delay
    // is already covered by the exponential-base path.
    const trades = [makeTrade(NOW_SEC - 60)];
    const { impl, calls } = buildFetchMock([errWithRetryAfter(429, 0), okJson(trades)]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 999_999, // deliberately huge — Retry-After:0 should win
    });

    expect(out).toBeDefined();
    expect(calls).toHaveLength(2);
  });

  it("retries later-page failures and returns partial+complete=false when exhausted", async () => {
    // First page ok, then 6 x 500 on page 2 → give up, return partial.
    const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => makeTrade(NOW_SEC - i * 10));
    const { impl, calls } = buildFetchMock([
      okJson(page1),
      errWithHeaders(500),
      errWithHeaders(500),
      errWithHeaders(500),
      errWithHeaders(500),
      errWithHeaders(500),
      errWithHeaders(500),
    ]);

    const out = await fetchTrades12h("0xmarket", {
      fetchImpl: impl,
      nowSec: NOW_SEC,
      retryBaseDelayMs: 0,
    });

    expect(out).toBeDefined();
    expect(out!.trades).toHaveLength(PAGE_SIZE);
    expect(out!.complete).toBe(false);
    expect(calls).toHaveLength(7); // 1 + 6 attempts on page 2
  });
});
