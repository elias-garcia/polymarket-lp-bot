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
