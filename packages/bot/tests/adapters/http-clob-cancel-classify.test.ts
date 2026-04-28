/**
 * Cancel-classification tests — locks down the rule that uncancelled orders
 * NEVER get silently treated as cancelled.
 *
 * Bug context (April 28 2026 incident, db-export.json):
 *   • 6,508 orders placed, 6,484 cancel events emitted → 24 phantom-cancelled.
 *   • The phantoms manifested as duplicate live orders on the exchange:
 *     order placed → drift → cancel-and-replace → CLOB returned an empty
 *     `not_canceled` map (and pre-fix code assumed "absence = success") →
 *     bot dropped local state, posted replacement at a new price, original
 *     stayed live → two simultaneous BUY orders at different prices, both
 *     outside the rewards zone as the market mid drifted.
 *
 *   The fix: parse the explicit `canceled` array from the API response and
 *   require an orderId to appear there (or in `not_canceled` with an
 *   "already gone" reason) before reporting it as cancelled. Anything else —
 *   including orderIds the API simply forgot to mention — falls into
 *   `failed`, which fires the order-manager's abort-on-unconfirmed guard.
 *
 * These tests pin that rule against future regressions.
 */

import { describe, it, expect } from "vitest";
import {
  classifyCancelBatch,
  classifyCancelReason,
} from "../../src/adapters/http-clob";

describe("classifyCancelReason — alreadyGone vs failure", () => {
  it.each([
    ["already canceled",          "alreadyGone"],
    ["already cancelled",         "alreadyGone"], // UK spelling
    ["already filled",            "alreadyGone"],
    ["fully filled",              "alreadyGone"],
    ["matched",                   "alreadyGone"],
    ["order not found",           "alreadyGone"],
    ["can't be found",            "alreadyGone"],
    ["does not exist",            "alreadyGone"],
    ["insufficient balance",      "failure"],
    ["invalid signature",         "failure"],
    ["rate limited",              "failure"],
    ["",                          "failure"],
    [null,                        "failure"],
    [undefined,                   "failure"],
  ])("%j → %s", (reason, expected) => {
    expect(classifyCancelReason(reason as string | null | undefined)).toBe(expected);
  });
});

describe("classifyCancelBatch — confirmation-first cancel attribution", () => {
  it("happy path: all orderIds in `canceled` → cancelled, no phantoms", () => {
    const result = classifyCancelBatch(["a", "b", "c"], {
      canceled: ["a", "b", "c"],
      not_canceled: {},
    });
    expect(result.cancelled).toEqual(["a", "b", "c"]);
    expect(result.failed).toEqual([]);
    expect(result.phantom).toEqual([]);
    expect(result.alreadyGone).toEqual([]);
  });

  it("THE BUG: orderId missing from BOTH lists is a phantom — must NOT be treated as cancelled", () => {
    // This is the exact failure mode that produced the 24 duplicate-orders
    // incident. The CLOB returned `canceled: []` and `not_canceled: {}` for a
    // batch of one — the matching engine ostensibly received the request but
    // never confirmed what happened. Pre-fix code computed
    // `cancelled = batch − not_canceled = ["lost"]` and the bot proceeded
    // to drop local state + place a replacement. Post-fix, "lost" lands in
    // `phantom` (a subset of `failed`) so the order-manager's
    // abort-on-unconfirmed guard refuses to place a duplicate.
    const result = classifyCancelBatch(["lost"], {
      canceled: [],
      not_canceled: {},
    });
    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual(["lost"]);
    expect(result.phantom).toEqual(["lost"]);
    expect(result.alreadyGone).toEqual([]);
  });

  it("partial confirmation: some confirmed, some phantom", () => {
    // The most realistic prod failure: a batch of 3, the API confirms 2 and
    // omits the third entirely (gateway race). The third must be reported
    // as failed so the caller knows it's still live.
    const result = classifyCancelBatch(["a", "b", "c"], {
      canceled: ["a", "b"],
      not_canceled: {},
    });
    expect(result.cancelled).toEqual(["a", "b"]);
    expect(result.failed).toEqual(["c"]);
    expect(result.phantom).toEqual(["c"]);
  });

  it("alreadyGone reasons are reclassified as cancelled (state cleanup)", () => {
    // Orders that were filled, already cancelled, or not found are
    // effectively gone from the exchange — local state should drop them.
    const result = classifyCancelBatch(["fresh", "matched", "missing"], {
      canceled: ["fresh"],
      not_canceled: {
        matched: "order matched",
        missing: "order not found",
      },
    });
    expect(result.cancelled).toEqual(["fresh", "matched", "missing"]);
    expect(result.alreadyGone).toEqual(["matched", "missing"]);
    expect(result.failed).toEqual([]);
    expect(result.phantom).toEqual([]);
  });

  it("genuine-failure reasons land in `failed`, NOT in `phantom`", () => {
    // `phantom` is reserved for "the API forgot to mention this orderId" —
    // it must NOT include orderIds the API actively rejected. Telemetry
    // distinguishes these because they need different operator response.
    const result = classifyCancelBatch(["bad"], {
      canceled: [],
      not_canceled: { bad: "insufficient balance" },
    });
    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual(["bad"]);
    expect(result.phantom).toEqual([]); // ← NOT a phantom
  });

  it("mixed: confirmed + alreadyGone + true failure + phantom in one response", () => {
    const result = classifyCancelBatch(["ok", "matched", "rejected", "ghost"], {
      canceled: ["ok"],
      not_canceled: {
        matched: "order already filled",
        rejected: "invalid signature",
      },
    });
    expect(result.cancelled).toEqual(["ok", "matched"]);
    expect(result.failed).toEqual(["rejected", "ghost"]);
    expect(result.alreadyGone).toEqual(["matched"]);
    expect(result.phantom).toEqual(["ghost"]);
  });

  it("empty batch → empty result, no crashes", () => {
    const result = classifyCancelBatch([], {
      canceled: [],
      not_canceled: {},
    });
    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.phantom).toEqual([]);
    expect(result.alreadyGone).toEqual([]);
  });

  it("API confirms an orderId we did NOT send → ignored (defensive)", () => {
    // Pathological: API reports cancelling something that wasn't in our
    // batch. We don't add it to `cancelled` (we never had it tracked)
    // and we still treat our batch member as a phantom.
    const result = classifyCancelBatch(["mine"], {
      canceled: ["someone_elses_order"],
      not_canceled: {},
    });
    expect(result.cancelled).toEqual([]);
    expect(result.failed).toEqual(["mine"]);
    expect(result.phantom).toEqual(["mine"]);
  });

  it("preserves batch order in `cancelled` (deterministic emit ordering)", () => {
    // The order-manager emits `order:cancelled` in iteration order.
    // Verify we don't accidentally reshuffle when interleaving with
    // alreadyGone reclassifications.
    const result = classifyCancelBatch(["a", "b", "c", "d"], {
      canceled: ["c", "a"], // reverse order in API response
      not_canceled: { d: "order not found" },
    });
    // batch.filter(...) preserves batch order.
    expect(result.cancelled).toEqual(["a", "c", "d"]);
    expect(result.failed).toEqual(["b"]);
    expect(result.phantom).toEqual(["b"]);
  });
});
