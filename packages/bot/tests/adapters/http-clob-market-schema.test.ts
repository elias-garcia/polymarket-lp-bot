/**
 * Schema transform tests for `clobMarketSchema`.
 *
 * Pins down the contract that `outcomeCount` (token count) and `negRisk`
 * flow through the schema correctly — these are the two fields the
 * scanner uses to distinguish:
 *
 *   • binary markets (outcomeCount === 2) — accepted, plain or negRisk
 *   • multi-outcome markets (outcomeCount > 2) — rejected with
 *     `multi_outcome` skip reason
 *
 * Background: every conditionId on Polymarket today is a binary market,
 * even within a negRisk multi-outcome event (each sibling conditionId
 * has its own YES/NO token pair). The filter is purely defensive —
 * lock down the schema's outcomeCount surfacing so a future Polymarket
 * change that introduces 3+ outcome conditionIds would be caught.
 */

import { describe, it, expect } from "vitest";
import { __clobMarketSchemaForTesting as clobMarketSchema } from "../../src/adapters/http-clob";

const baseRow = {
  condition_id: "0xCONDITION",
  active: true,
  closed: false,
  enable_order_book: true,
  question: "Will X happen?",
  end_date_iso: null,
  game_start_time: null,
  minimum_tick_size: 0.01,
  maker_base_fee: 0,
  minimum_order_size: 5,
};

describe("clobMarketSchema — outcomeCount and negRisk surfacing", () => {
  it("plain binary market: outcomeCount=2, negRisk=false", () => {
    const parsed = clobMarketSchema.parse({
      ...baseRow,
      tokens: [
        { token_id: "TOK_YES", outcome: "Yes", price: 0.40 },
        { token_id: "TOK_NO", outcome: "No", price: 0.60 },
      ],
      neg_risk: false,
    });
    expect(parsed.outcomeCount).toBe(2);
    expect(parsed.negRisk).toBe(false);
    expect(parsed.yesTokenId).toBe("TOK_YES");
    expect(parsed.noTokenId).toBe("TOK_NO");
  });

  it("negRisk binary market: outcomeCount=2, negRisk=true", () => {
    // The scenario the user cares about — sibling of a multi-outcome
    // event (e.g. "Will Player X win the tournament?"). Single
    // conditionId, 2 tokens, neg_risk=true.
    const parsed = clobMarketSchema.parse({
      ...baseRow,
      tokens: [
        { token_id: "TOK_YES", outcome: "Yes", price: 0.20 },
        { token_id: "TOK_NO", outcome: "No", price: 0.80 },
      ],
      neg_risk: true,
      neg_risk_market_id: "0xPARENT_EVENT",
    });
    expect(parsed.outcomeCount).toBe(2);
    expect(parsed.negRisk).toBe(true);
    expect(parsed.negRiskMarketId).toBe("0xPARENT_EVENT");
  });

  it("multi-outcome market: outcomeCount > 2 (defensive — should never happen on current Polymarket)", () => {
    // Hypothetical 3-outcome market — the bot's two-sided LP strategy
    // would not generalise here. The schema must surface
    // outcomeCount=3 so the scanner can reject it with the
    // `multi_outcome` skip reason rather than silently misbehaving.
    const parsed = clobMarketSchema.parse({
      ...baseRow,
      tokens: [
        { token_id: "TOK_A", outcome: "A", price: 0.5 },
        { token_id: "TOK_B", outcome: "B", price: 0.3 },
        { token_id: "TOK_C", outcome: "C", price: 0.2 },
      ],
      neg_risk: false,
    });
    expect(parsed.outcomeCount).toBe(3);
  });

  it("missing tokens array: outcomeCount=0", () => {
    // Defensive: a malformed API response with no tokens should still
    // parse (other validation may catch it later) but surface
    // outcomeCount=0 so the scanner can short-circuit.
    const parsed = clobMarketSchema.parse({
      ...baseRow,
      neg_risk: false,
    });
    expect(parsed.outcomeCount).toBe(0);
  });

  it("yesTokenId/noTokenId resolution: prefers explicit Yes/No outcome name", () => {
    // The scanner relies on Yes/No name resolution — fall back to
    // first/second token only when neither outcome is named.
    const parsed = clobMarketSchema.parse({
      ...baseRow,
      tokens: [
        // Out-of-order on purpose: NO first, YES second.
        { token_id: "TOK_NO", outcome: "No", price: 0.60 },
        { token_id: "TOK_YES", outcome: "Yes", price: 0.40 },
      ],
      neg_risk: false,
    });
    expect(parsed.yesTokenId).toBe("TOK_YES");
    expect(parsed.noTokenId).toBe("TOK_NO");
    expect(parsed.outcomeCount).toBe(2);
  });
});
