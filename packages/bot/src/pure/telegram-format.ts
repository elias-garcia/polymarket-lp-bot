/**
 * Shared formatting helpers for Telegram messages.
 *
 * Used by `core/event-notifier.ts` (Fill / Dump) and
 * `engines/unwind-engine.ts` (Unwind started / stuck / complete + FAK
 * triggered) so every notification renders the market name the same way:
 * an HTML link to the Polymarket event page when we know the slug, plain
 * escaped text otherwise.
 *
 * Telegram parses `<a>`, `<b>`, `<i>`, `<code>` and a few other tags when
 * the bot calls `sendMessage` with `parse_mode: "HTML"`. Anything else has
 * to be escaped or the message is rejected.
 */

/** Escape HTML special chars so titles like "A < B" don't break parsing. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Wrap `title` in an `<a href>` pointing at the Polymarket event page when
 * we have a slug. Otherwise return the escaped title verbatim — safer than
 * fabricating a URL from the marketId hex (Polymarket's market routes are
 * keyed by event slug, not conditionId).
 *
 * The title is HTML-escaped inside the anchor; the slug is URL-encoded so
 * an unexpected character can't break the href.
 */
export function marketLink(
  title: string,
  eventSlug: string | null | undefined,
): string {
  if (eventSlug === null || eventSlug === undefined || eventSlug === "") {
    return escapeHtml(title);
  }
  const href = `https://polymarket.com/event/${encodeURIComponent(eventSlug)}`;
  return `<a href="${href}">${escapeHtml(title)}</a>`;
}

/**
 * Truncate a 0x-prefixed marketId hex to a readable short form for the
 * cases where the bot has a position on a market it has no config for
 * (boot-time orphan, manual UI buy on a market the scanner never saw).
 * Returns "0xabcdef…1234" — first 8 hex chars after `0x`, ellipsis, last
 * 4 chars. For any non-0x string returns the input as-is.
 *
 * Callers should prefer the actual market title; this is a last-resort
 * fallback so the operator at least has something readable to grep.
 */
export function shortMarketId(marketId: string): string {
  if (!marketId.startsWith("0x") || marketId.length < 14) return marketId;
  return `${marketId.slice(0, 10)}…${marketId.slice(-4)}`;
}

/**
 * Format a price with the market's grid precision.
 *
 * Polymarket markets use one of three tick sizes — 0.01, 0.001, 0.0001 —
 * and the operator-readable price string must show every digit the
 * exchange uses, otherwise notifications round-trip through 2dp and
 * silently lose the third (or fourth) decimal. The Khamenei 2026 Iran
 * market is the prod reproducer: tickSize 0.001, actual SELL price
 * 0.651, telegram showed "$0.65" and the operator couldn't tell whether
 * the bot had honoured the safety floor on a sub-0.01 move.
 *
 * Decimals = `-log10(tickSize)`, clamped to [2, 4]:
 *   tickSize 0.01   → 2dp   "$0.65"
 *   tickSize 0.001  → 3dp   "$0.651"
 *   tickSize 0.0001 → 4dp   "$0.6510"
 *
 * The clamp keeps fall-throughs safe: a non-finite or zero tickSize
 * defaults to 2dp (the most common grid), matching the legacy display
 * exactly so any regression surfaces only on fine-tick markets.
 *
 * Returns the raw decimal string — callers add the `$` prefix
 * themselves to keep this helper composable in non-USD contexts.
 */
export function priceDecimalsForTick(tickSize: number): number {
  if (!Number.isFinite(tickSize) || tickSize <= 0) return 2;
  const decimals = Math.round(-Math.log10(tickSize));
  if (!Number.isFinite(decimals)) return 2;
  return Math.max(2, Math.min(4, decimals));
}

export function formatPriceForTick(price: number, tickSize: number): string {
  return price.toFixed(priceDecimalsForTick(tickSize));
}
