/**
 * Cashflow-only P&L from Polymarket activity records.
 *
 * The dashboard P&L must always be derived from the wallet's actual trade
 * history (data-api `/activity`), not from the bot's DB. The DB-stored
 * `realizedPnl` was based on dump spread cost only and missed the BUY-side
 * cost basis entirely, which led to a +$3k headline figure when the wallet
 * was actually down ~$2k.
 *
 * Formula (per market, then summed):
 *   pnl = Σ SELL.usdcSize  −  Σ BUY.usdcSize
 *
 * Open inventory is intentionally NOT marked-to-market here. Tokens the bot
 * still holds count as a negative until they are sold or resolved. This
 * matches the actual USDC that has moved in/out of the wallet and is the
 * same number a user would compute by hand from Polymarket's UI.
 */

export type RawTradeActivity = Readonly<{
  /** "BUY" or "SELL" — case-sensitive as returned by the activity endpoint. */
  side: string;
  /** USDC notional for this fill (price × size, no fees). */
  usdcSize: number;
  /** Polymarket marketId (conditionId). Used to bucket per-market P&L. */
  conditionId: string;
}>;

export type CashflowPnlResult = Readonly<{
  /** Sum of per-market P&L. */
  totalPnl: number;
  /** Per-market P&L keyed by conditionId. Includes only markets with trades. */
  perMarket: Record<string, number>;
}>;

/**
 * Group trades by conditionId, sum SELL proceeds and subtract BUY costs,
 * return per-market and total.
 *
 * Trades with empty/missing conditionId are bucketed under "unknown" so
 * they're still reflected in the total — silently dropping them would hide
 * money movement from the operator.
 */
export function computeCashflowPnl(
  trades: ReadonlyArray<RawTradeActivity>,
): CashflowPnlResult {
  const perMarket: Record<string, number> = {};

  for (const t of trades) {
    if (!Number.isFinite(t.usdcSize) || t.usdcSize === 0) continue;
    const key = t.conditionId !== "" ? t.conditionId : "unknown";
    const signed = t.side === "SELL"
      ? t.usdcSize
      : t.side === "BUY"
        ? -t.usdcSize
        : 0;
    if (signed === 0) continue;
    perMarket[key] = (perMarket[key] ?? 0) + signed;
  }

  let totalPnl = 0;
  for (const v of Object.values(perMarket)) totalPnl += v;

  return { totalPnl, perMarket };
}
