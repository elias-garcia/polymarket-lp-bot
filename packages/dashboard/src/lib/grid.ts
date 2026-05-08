/**
 * Polymarket exchange amount-precision rules, mirrored as a pure helper
 * so the dashboard can apply the same "is this residual sellable?" test
 * the bot's reducer uses.
 *
 * Why this lives in the dashboard (not @polymarket/bot): the dashboard
 * package intentionally does NOT depend on the bot. The bot's
 * `floorDumpSize` lives in packages/bot/src/pure/dump.ts and is the
 * authoritative implementation; this file is a 4-line copy. The
 * exchange's precision rules are stable; if they ever change, both
 * sides need to update together — the doc comments cross-reference each
 * other so the link is visible to whoever edits next.
 *
 * Used by:
 *   • api/cockpit — to skip unwinding cards for residuals the bot
 *     can't sell on the exchange grid.
 *   • lib/activity-pnl — to mark a (conditionId, asset) bucket as
 *     "closed" when its open inventory is structurally unsellable,
 *     so its cashflow flows into headline P&L instead of being
 *     stranded forever.
 */

/**
 * Mirror of `floorDumpSize` from packages/bot/src/pure/dump.ts.
 *
 * Returns the largest size the bot could legally sign as a SELL on a
 * market with this tickSize, or 0 if the input rounds below the grid
 * (i.e. the residual is structurally unsellable).
 *
 * Polymarket SELL precision: maker_amount ≤ 2dp, taker_amount ≤ 4dp.
 * With price at N decimals (N = -log10(tickSize)), size must have
 * ≤ min(2, 4 − N) decimals so taker_amount stays ≤ 4dp:
 *
 *   tickSize 0.01   (price 2dp) → size 2dp → grid 0.01
 *   tickSize 0.001  (price 3dp) → size 1dp → grid 0.1
 *   tickSize 0.0001 (price 4dp) → size 0dp → grid 1.0
 *
 * Float-stable: scales up, rounds within ~1e-9, then floors. Avoids the
 * `1338.64 * 100 → 133863.99999999997` trap that bites a naive
 * `Math.floor(size * scale)` chain.
 */
export function floorDumpSizeAtGrid(size: number, tickSize: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  if (!(tickSize > 0)) return 0;
  const priceDecimals = Math.round(-Math.log10(tickSize));
  const sizeDecimals = Math.max(0, Math.min(2, 4 - priceDecimals));
  const scale = Math.pow(10, sizeDecimals);
  const stable = Math.round(size * scale * 1e9) / 1e9;
  return Math.floor(stable) / scale;
}
