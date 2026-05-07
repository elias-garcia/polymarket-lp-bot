import { describe, it, expect } from "vitest";
import { vwAvgInTakerSpace } from "../../src/pure/fill-attribution";

// ─── vwAvgInTakerSpace ────────────────────────────────────────────────
//
// The fill-handler used to call a plain volume-weighted average over
// `maker_orders[].price`, blind to the maker's `outcome`. That worked
// for direct same-outcome matches (NO BUYer hitting our SELL NO) but
// silently inverted prices on complementary fills via the CTF / negRisk
// split mechanism (YES SELLer matching our SELL NO). The dump_price
// recorded in DB was `1 − actualNoPrice` for those rows — every cockpit
// "Recent dumps" entry on a negRisk binary unwind showed the wrong
// sign of the loss. `vwAvgInTakerSpace` is the focused fix.

describe("vwAvgInTakerSpace", () => {
  // ── Real production fixture (Marine Tondelier 2027 election market) ──
  // negRisk binary YES/NO market. Bot SELL NO @ floor 0.57, matched
  // against three YES SELLers via the negRiskCtfExchange split.
  // All three makers have outcome "Yes" and YES-space prices 0.39 / 0.39
  // / 0.40. The trade's top-level price is 0.60 (NO-space) — that's the
  // taker's avg, and the helper must reproduce it.
  it("Marine Tondelier complementary fill: 29.69 NO @ 0.60 from YES makers at 0.39/0.39/0.40", () => {
    const makers = [
      { order_id: "a", asset_id: "55291...", matched_amount: 6.36, outcome: "Yes", owner: "u1", price: 0.39 },
      { order_id: "b", asset_id: "55291...", matched_amount: 8.33, outcome: "Yes", owner: "u2", price: 0.39 },
      { order_id: "c", asset_id: "55291...", matched_amount: 15.00, outcome: "Yes", owner: "u3", price: 0.40 },
    ];
    const result = vwAvgInTakerSpace("No", makers);
    expect(result.size).toBeCloseTo(29.69, 5);
    // (6.36×0.61 + 8.33×0.61 + 15×0.60) / 29.69 ≈ 0.6049
    // Stored as the dump_price; matches the WS top-level `price: 0.6`
    // (which Polymarket reports rounded). Without the helper, we'd have
    // averaged 0.39/0.39/0.40 directly and stored ≈ 0.395.
    expect(result.price).toBeCloseTo(0.6049, 3);
    // Bright-line check: must be above the safety floor (0.57), proving
    // this fill HONORED the bot's signed limit. Pre-fix, the recorded
    // 0.395 looked like a catastrophic floor breach.
    expect(result.price).toBeGreaterThan(0.57);
  });

  // ── Same-outcome (direct match) — no conversion needed ────────────
  it("same-outcome SELL NO matched against NO BUYers: vwAvg unchanged", () => {
    // Bot SELL NO; counterparties are NO BUYers (their `outcome` matches
    // the bot's). Maker prices are already in NO-space. Helper must
    // pass them through without modification.
    const makers = [
      { order_id: "a", asset_id: "no_token", matched_amount: 100, outcome: "No", owner: "u1", price: 0.62 },
      { order_id: "b", asset_id: "no_token", matched_amount: 50, outcome: "No", owner: "u2", price: 0.60 },
    ];
    const result = vwAvgInTakerSpace("No", makers);
    expect(result.size).toBe(150);
    // (100×0.62 + 50×0.60) / 150 = 0.6133
    expect(result.price).toBeCloseTo(0.6133, 4);
  });

  // ── Mirror of the production fixture: BUY YES via complementary ──
  it("BUY YES matched against NO SELLers: maker NO-space prices flip to YES-space", () => {
    // The other half of the symmetry. Bot BUY YES at $0.61 (taker side
    // = BUY YES). Counterparties are NO SELLers at NO-space $0.39.
    // The taker's avg in YES-space is 1 − 0.39 = 0.61.
    const makers = [
      { order_id: "a", asset_id: "no_token", matched_amount: 10, outcome: "No", owner: "u1", price: 0.39 },
    ];
    const result = vwAvgInTakerSpace("Yes", makers);
    expect(result.price).toBeCloseTo(0.61, 5);
  });

  // ── Mixed outcome (some direct, some complementary) ───────────────
  it("mixed outcomes: combines same-outcome and flipped-outcome contributions", () => {
    // Bot SELL NO. Two NO-side makers at 0.62 (direct) and one YES-side
    // maker at 0.39 (complementary, in NO-space = 0.61). Volume-weighted
    // avg over all three is in NO-space.
    const makers = [
      { order_id: "a", asset_id: "no_token", matched_amount: 50, outcome: "No", owner: "u1", price: 0.62 },
      { order_id: "b", asset_id: "no_token", matched_amount: 50, outcome: "No", owner: "u2", price: 0.62 },
      { order_id: "c", asset_id: "yes_token", matched_amount: 100, outcome: "Yes", owner: "u3", price: 0.39 },
    ];
    const result = vwAvgInTakerSpace("No", makers);
    expect(result.size).toBe(200);
    // (50×0.62 + 50×0.62 + 100×(1−0.39)) / 200 = (31 + 31 + 61) / 200 = 0.615
    expect(result.price).toBeCloseTo(0.615, 5);
  });

  // ── Empty makers ──────────────────────────────────────────────────
  it("empty makers: returns zero size and zero price", () => {
    const result = vwAvgInTakerSpace("No", []);
    expect(result.size).toBe(0);
    expect(result.price).toBe(0);
  });

  // ── Case sensitivity: outcome strings just need to match ─────────
  it('outcome equality is exact-string: "YES" maker vs "YES" taker counts as same outcome', () => {
    // Older fixtures + some surfaces use uppercase "YES"/"NO". The
    // comparison is string-equality, so as long as the WS payload uses
    // consistent casing within a message, the helper is right.
    const makers = [
      { order_id: "a", asset_id: "no_token", matched_amount: 10, outcome: "YES", owner: "u1", price: 0.50 },
    ];
    const sameOutcome = vwAvgInTakerSpace("YES", makers);
    expect(sameOutcome.price).toBe(0.50);

    const differentOutcome = vwAvgInTakerSpace("NO", makers);
    expect(differentOutcome.price).toBe(0.50); // 1 − 0.50 = 0.50, palindromic
  });

  // ── Asymmetric palindrome guard ──────────────────────────────────
  // Catches a regression where a future implementation accidentally
  // applied `1 − price` in BOTH branches. The above 0.50/0.50 case is
  // palindromic (1 − 0.50 = 0.50), so it doesn't disambiguate. Use 0.42
  // to lock the direction down.
  it("asymmetric: same-outcome 0.42 stays 0.42; different-outcome 0.42 becomes 0.58", () => {
    const makers = [
      { order_id: "a", asset_id: "tok", matched_amount: 1, outcome: "Yes", owner: "u1", price: 0.42 },
    ];
    const same = vwAvgInTakerSpace("Yes", makers);
    expect(same.price).toBeCloseTo(0.42, 6);

    const flipped = vwAvgInTakerSpace("No", makers);
    expect(flipped.price).toBeCloseTo(0.58, 6);
  });
});
