/**
 * Pure helpers for fill-attribution math.
 *
 * Lives separately from `engines/fill-handler-engine.ts` so the unit
 * tests can pin down the exact behaviour without the WS / state-store /
 * adapter machinery sitting between the math and the assertion.
 *
 * ── Background: complementary fills via the CTF split mechanism ────────
 *
 * Polymarket binary markets (both plain and negRisk) have TWO outcome
 * tokens — YES and NO — each with its own asset_id. Each token has its
 * own price, and the prices are duals: `priceYes + priceNo == 1` always.
 *
 * The matching engine matches our orders against counterparties on the
 * MERGED book. For our SELL on the NO token, counterparties can be
 * either:
 *
 *   (a) NO BUYers   — direct match on the NO orderbook. The maker's
 *                     `outcome` is `"No"`, the maker's `price` is in
 *                     NO-space (i.e., USDC per NO token). Same units as
 *                     our sell limit.
 *
 *   (b) YES SELLers — complementary match via the CTF split mechanism.
 *                     Our 1 NO + their 1 YES → mint 1 USDC, distributed
 *                     by the matched prices. The maker's `outcome` is
 *                     `"Yes"` and the maker's `price` is in YES-space
 *                     (USDC per YES token), which is `1 − priceNo`.
 *
 * The trade-event WebSocket message reports the top-level `outcome` /
 * `price` from the TAKER's perspective (so the bot can read the avg
 * price it actually received), but each `maker_orders[i]` entry is from
 * THAT MAKER's perspective: their `outcome` and their `price`.
 *
 * Naively averaging `maker_orders[i].price` produces the wrong number
 * whenever any maker is on the complementary outcome — the YES-space
 * prices have to be flipped to NO-space (or vice versa) before they're
 * comparable to our taker-side fill price.
 *
 * `vwAvgInTakerSpace` does that conversion: each maker's contribution
 * is weighted by `matched_amount`, and the price is left as-is when the
 * maker is on the same outcome as the taker, or flipped to `1 − price`
 * when the maker is on the complementary outcome.
 */

/**
 * Outcome string from the WS payload — production observes both "Yes"/"No"
 * (e.g. user-channel TRADE events) and "YES"/"NO" (some other surfaces),
 * so this is intentionally a free-form `string` rather than a literal
 * union. The conversion only cares about equality between the taker's
 * outcome and each maker's outcome; whatever casing the wire uses is
 * fine as long as it's consistent within a single message.
 */
export type TakerOutcome = string;

/** A maker order from the WS trade event's `maker_orders[]` array. */
export type MakerOrder = Readonly<{
  matched_amount: number;
  outcome: string;
  price: number;
}>;

/**
 * Volume-weighted average price across maker orders, expressed in the
 * TAKER's outcome's price space.
 *
 * Same-outcome makers contribute `price × size` directly. Different-
 * outcome (complementary) makers contribute `(1 − price) × size` —
 * converting their YES-space price to our NO-space (or vice versa).
 *
 * Returns `{ size: 0, price: 0 }` when the input is empty so callers
 * can fall back to the WS message's top-level `price`/`size` fields.
 *
 * @param takerOutcome - The taker's outcome (the bot's outcome on a
 *                       fill we're aggregating).
 * @param makers       - The `maker_orders[]` array from the WS trade event.
 */
export function vwAvgInTakerSpace(
  takerOutcome: TakerOutcome,
  makers: ReadonlyArray<MakerOrder>,
): { size: number; price: number } {
  let size = 0;
  let usdc = 0;
  for (const m of makers) {
    const priceInTakerSpace =
      m.outcome === takerOutcome ? m.price : 1 - m.price;
    size += m.matched_amount;
    usdc += priceInTakerSpace * m.matched_amount;
  }
  return { size, price: size > 0 ? usdc / size : 0 };
}
