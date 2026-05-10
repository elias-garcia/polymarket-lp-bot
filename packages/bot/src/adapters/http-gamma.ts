/**
 * Gamma API adapter — fetches market data from Polymarket's public API.
 *
 * This is the only module that touches the Gamma API. It owns:
 *   - HTTP fetching
 *   - Zod parsing of raw JSON
 *   - Enrichment: resolving token IDs, computing derived fields,
 *     normalizing nullables to concrete defaults
 *
 * The output is a fully enriched GammaMarket[] domain type.
 * Scoring, filtering, and parameter estimation live in pure/market-scoring.ts.
 */

import { z } from "zod";
import type { GammaMarket } from "../domain/gamma-market";

const FETCH_LIMIT = 500;

// ─── Parsing Helpers ────────────────────────────────────────────

/** Parse a JSON-encoded string into an array, or pass through if already an array. */
function jsonStringToArray(val: unknown): unknown[] {
  if (Array.isArray(val)) {
    return val as unknown[];
  }
  if (typeof val === "string") {
    try {
      const parsed: unknown = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// ─── Zod Schema (raw API shape) ────────────────────────────────

const gammaRawSchema = z.object({
  conditionId: z.string(),
  question: z.string().nullable().default(""),
  slug: z.string().nullable().default(""),
  outcomes: z.preprocess(jsonStringToArray, z.array(z.string())),
  outcomePrices: z.preprocess(
    (val) => jsonStringToArray(val).map(Number),
    z.array(z.number()),
  ),
  clobTokenIds: z.preprocess(jsonStringToArray, z.array(z.string())),
  active: z.boolean().nullable().default(false),
  closed: z.boolean().nullable().default(false),
  negRisk: z.boolean().nullable().default(false),
  volume24hr: z.coerce.number().nullable().default(0),
  liquidityNum: z.coerce.number().nullable().default(0),
  spread: z.coerce.number().nullable().default(0),
  bestBid: z.coerce.number().nullable().default(0),
  bestAsk: z.coerce.number().nullable().default(0),
  endDateIso: z.string().nullable().optional(),
  rewardsMinSize: z.coerce.number().nullable().default(0),
  rewardsMaxSpread: z.coerce.number().nullable().default(0),
  acceptingOrders: z.boolean().nullable().default(true),
  enableOrderBook: z.boolean().nullable().default(true),
  orderPriceMinTickSize: z.coerce.number().nullable().default(0.01),
  orderMinSize: z.coerce.number().nullable().default(5),
  groupItemTitle: z.string().nullable().optional(),
  negRiskMarketID: z.string().nullable().optional(),
  negRiskOther: z.boolean().nullable().default(false),
  /**
   * Scheduled kickoff for sports match markets (ISO 8601). Empirically tracks
   * CLOB's `game_start_time` field 1:1 — null on tournament/futures markets and
   * populated only for single-game match markets. Used by the scanner's
   * `no_event_schedule` and `starts_too_soon` gates as a drop-in replacement
   * for the per-market CLOB fetch.
   */
  gameStartTime: z.string().nullable().optional(),
  /**
   * Parent-event metadata. Polymarket renders multi-market events under a
   * SINGLE event page (e.g. "MLB: 2026 AL Central Champion"
   * `/event/mlb-2026-al-central-champion`), and each per-market row inside
   * carries its own `slug` (`will-detroit-tigers-win-the-2026-al-central-title`).
   * The market's `slug` does not resolve to a working URL on the multi-market
   * frontend route — only the parent `events[0].slug` does. We pick the first
   * event because Polymarket's data model only ever carries one parent event
   * per market today (the array shape is forward-compatibility surface, not a
   * real one-to-many relationship). For binary YES/NO markets that aren't
   * grouped under a multi-market event, `events[0].slug` typically equals the
   * market's own `slug` so callers see no behavioural change.
   */
  events: z
    .array(z.object({ slug: z.string().nullable().optional() }))
    .optional(),
});

type GammaRaw = z.output<typeof gammaRawSchema>;

// ─── Enrichment (raw → domain) ─────────────────────────────────

function deriveTitle(raw: GammaRaw): string {
  const base = (raw.question ?? "").replace(/^Will /, "").replace(/\?$/, "");
  if (raw.negRisk && raw.groupItemTitle) {
    return `${base} — ${raw.groupItemTitle}`;
  }
  return base;
}

/**
 * Human-readable outcome names for the YES and NO legs.
 *
 *   • Binary YES/NO market (e.g. "Will rates be cut in March?"):
 *       outcomeYes = "Yes", outcomeNo = "No". The bot's enrich path only
 *       admits markets with these outcomes, so this is the common case.
 *
 *   • negRisk match market (Polymarket's "X vs Y" group, e.g. "Mauthausen:
 *     Sandro Kopp vs David Jorda Sanchis — Sandro Kopp"):
 *       outcomeYes = the YES side's player/team (`groupItemTitle`).
 *       outcomeNo  = parsed from the "X vs Y" pattern in the question/title:
 *         the OTHER name in the pair. Falls back to "No" if the pattern
 *         doesn't match — the cockpit then degrades to YES/NO labels.
 *
 * Cheap to compute and stable: result depends only on the raw fields, so
 * downstream callers can rely on a (yesTokenId, noTokenId) being paired
 * with a (yesName, noName) without any extra Gamma lookup.
 */
function deriveOutcomeNames(raw: GammaRaw): { yes: string; no: string } {
  // Binary path: the gamma `outcomes` array is ["Yes", "No"] (or some
  // case-variant). Use whichever string matches; defaults pin both to
  // "Yes"/"No" for any market that slipped through resolveTokenIds.
  const yesIdx = raw.outcomes.findIndex((o) => o.toLowerCase() === "yes");
  const noIdx = raw.outcomes.findIndex((o) => o.toLowerCase() === "no");
  const binYes = yesIdx !== -1 ? raw.outcomes[yesIdx]! : "Yes";
  const binNo = noIdx !== -1 ? raw.outcomes[noIdx]! : "No";

  // negRisk match: groupItemTitle is the YES-side player/team. We
  // surface that and try to extract the opponent from the question
  // (which on Polymarket negRisk match markets typically reads
  // "X vs Y" or "X: A vs B"). The two sides of "vs" are the two
  // outcomes; whichever DOESN'T match groupItemTitle is the NO name.
  if (raw.negRisk && raw.groupItemTitle !== undefined && raw.groupItemTitle !== null && raw.groupItemTitle !== "") {
    const yes = raw.groupItemTitle.trim();
    const question = raw.question ?? "";
    // Match " A vs B" — the trailing pair after any prefix. Tolerates
    // " vs " in any case ("VS", " Vs ", etc.) and trims punctuation.
    const m = question.match(/(?:^|:\s*)(.+?)\s+vs\s+(.+?)(?:\?|$)/i);
    if (m !== null) {
      const a = m[1]!.trim();
      const b = m[2]!.trim();
      // Prefer the side that doesn't match groupItemTitle. Compare
      // case-insensitively to absorb "Sandro Kopp" vs "Sandro Kopp."
      // and similar trivial variants.
      const yesLower = yes.toLowerCase();
      if (a.toLowerCase() === yesLower) return { yes, no: b };
      if (b.toLowerCase() === yesLower) return { yes, no: a };
      // groupItemTitle didn't match either side cleanly — surface the
      // YES name we know and leave the NO side generic. Better than
      // mislabelling.
      return { yes, no: binNo };
    }
    return { yes, no: binNo };
  }

  return { yes: binYes, no: binNo };
}

function resolveTokenIds(
  raw: GammaRaw,
): { yesTokenId: string; noTokenId: string } | null {
  if (raw.outcomes.length !== 2 || raw.clobTokenIds.length !== 2) {
    return null;
  }

  const yesIdx = raw.outcomes.findIndex((o) => o.toLowerCase() === "yes");
  const noIdx = raw.outcomes.findIndex((o) => o.toLowerCase() === "no");
  if (yesIdx === -1 || noIdx === -1) {
    return null;
  }

  const yesToken = raw.clobTokenIds[yesIdx];
  const noToken = raw.clobTokenIds[noIdx];
  if (yesToken === undefined || noToken === undefined) {
    return null;
  }

  return { yesTokenId: yesToken, noTokenId: noToken };
}

function deriveMidpoint(raw: GammaRaw): number {
  const yesIdx = raw.outcomes.findIndex((o) => o.toLowerCase() === "yes");
  const price = yesIdx !== -1 ? raw.outcomePrices[yesIdx] : undefined;
  return price ?? 0.5;
}

function deriveNativeSpread(raw: GammaRaw): number {
  if ((raw.spread ?? 0) > 0) {
    return raw.spread ?? 0;
  }
  if ((raw.bestAsk ?? 0) > 0 && (raw.bestBid ?? 0) > 0) {
    return (raw.bestAsk ?? 0) - (raw.bestBid ?? 0);
  }
  if (raw.outcomePrices.length === 2) {
    const p0 = raw.outcomePrices[0];
    const p1 = raw.outcomePrices[1];
    if (p0 !== undefined && p1 !== undefined) {
      return Math.max(0, 1 - p0 - p1);
    }
  }
  return 0;
}

function deriveDaysUntilResolution(raw: GammaRaw): number | null {
  if (!raw.endDateIso || raw.endDateIso === "") {
    return null;
  }
  const end = new Date(raw.endDateIso);
  if (isNaN(end.getTime())) {
    return null;
  }
  return (end.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
}

/**
 * Enrich a raw Zod-parsed market into the GammaMarket domain type.
 * Returns null if the market can't be enriched (non-binary outcomes, missing token IDs).
 */
function enrichMarket(raw: GammaRaw): GammaMarket | null {
  const tokens = resolveTokenIds(raw);
  if (tokens === null) {
    return null;
  }

  return {
    conditionId: raw.conditionId,
    title: deriveTitle(raw),
    slug: raw.slug ?? "",

    yesTokenId: tokens.yesTokenId,
    noTokenId: tokens.noTokenId,

    active: raw.active ?? false,
    closed: raw.closed ?? false,
    negRisk: raw.negRisk ?? false,
    negRiskMarketID: raw.negRiskMarketID ?? null,
    negRiskOther: raw.negRiskOther ?? false,
    acceptingOrders: raw.acceptingOrders ?? true,
    enableOrderBook: raw.enableOrderBook ?? true,

    volume24h: raw.volume24hr ?? 0,
    liquidity: raw.liquidityNum ?? 0,
    midpoint: deriveMidpoint(raw),
    nativeSpread: deriveNativeSpread(raw),
    bestBid: raw.bestBid ?? 0,
    bestAsk: raw.bestAsk ?? 0,

    endDateIso: raw.endDateIso ?? null,
    daysUntilResolution: deriveDaysUntilResolution(raw),

    rewardsMinSize: raw.rewardsMinSize ?? 0,
    rewardsMaxSpread: raw.rewardsMaxSpread ?? 0,

    orderPriceMinTickSize: raw.orderPriceMinTickSize ?? 0.01,
    orderMinSize: raw.orderMinSize ?? 5,
  };
}

// ─── Types ───────────────────────────────────────────────────────

export type HttpGammaFetchResult = Readonly<{
  markets: GammaMarket[];
  parseErrors: number;
}>;

/**
 * CLOB-shaped subset of Gamma fields, structurally identical to ClobMarket
 * (see adapters/http-clob.ts). The reward scanner uses this as a drop-in
 * replacement for `clobAdapter.getMarket()` so a single batched Gamma call
 * can replace N per-market CLOB fetches.
 *
 * `makerFeeRate` is hardcoded to 0 because Gamma does not expose the explicit
 * `maker_base_fee` rate. LP reward markets are universally 0 bps maker on
 * Polymarket today (verified by spot-checking sports_fees_v2 / crypto_fees_v2
 * markets via CLOB), so this default is accurate. The field is retained on
 * LpMarketConfig + events as a cheap audit hook.
 */
export type GammaClobLikeMarket = {
  conditionId: string;
  gameStartTime: string | null;
  /**
   * Formal resolution deadline (ISO 8601). Populated on tournament/
   * season-winner markets that have a settlement date but no individual
   * game kickoff (e.g. "Will the Mariners win the 2026 AL West?" with
   * endDateIso = 2026-09-30). The scanner falls back to this when
   * `gameStartTime` is null so these markets aren't rejected by the
   * `no_event_schedule` filter. See `resolveMarketDeadline` in
   * pure/market-filter.ts.
   */
  endDateIso: string | null;
  yesTokenId: string | undefined;
  noTokenId: string | undefined;
  negRisk: boolean;
  negRiskMarketId: string | null;
  tickSize: number;
  makerFeeRate: number;
  minOrderSize: number;
  /**
   * Human-readable market title (e.g. "Mauthausen: Sandro Kopp vs David
   * Jorda Sanchis"). Empty string if Gamma didn't supply one.
   * Surfaced for the orphan-position market_config hydration path —
   * the reward scanner ignores this field and pulls the title from its
   * own row mapping.
   */
  title: string;
  /**
   * Polymarket event slug (used for `https://polymarket.com/event/{slug}`
   * links). Empty string if absent.
   */
  eventSlug: string;
  /**
   * Human-readable outcome names. For binary markets these are
   * "Yes"/"No"; for negRisk match markets they're the player/team
   * names (e.g. "Antoine Ghibaudo" / "Andrej Nedic"). Surfaced so
   * downstream consumers (DB persistence + cockpit) can show
   * outcome-named labels without a sibling-market lookup at render
   * time. See `deriveOutcomeNames` for the resolution rules.
   */
  outcomeYes: string;
  outcomeNo: string;
};

export type HttpGammaAdapterDeps = {
  gammaUrl: string;
};

export type HttpGammaAdapter = {
  /** Fetch active markets ordered by 24h volume descending. */
  fetchMarkets(): Promise<HttpGammaFetchResult>;
  /**
   * Fetch volume24h for a specific set of markets by condition ID.
   * Returns a Map<conditionId, volume24h>. Markets that fail to parse
   * or are not returned by the API are absent from the map (not an error).
   */
  fetchVolume(conditionIds: string[]): Promise<Map<string, number>>;
  /**
   * Batched CLOB-equivalent enrichment. Returns the CLOB-shaped subset the
   * reward scanner needs (tokens, gameStartTime, neg_risk, tickSize,
   * minOrderSize, makerFeeRate) for the requested condition IDs in one (or a
   * few) HTTP calls — replacing N per-market CLOB fetches and the rate-limit
   * pressure they cause.
   *
   * Markets absent from the response are omitted from the returned Map. The
   * scanner falls back to CLOB getMarket() for misses so we still surface a
   * structured `clob_failed` skip when both APIs disagree about a market's
   * existence.
   */
  fetchClobLike(conditionIds: string[]): Promise<Map<string, GammaClobLikeMarket>>;
};

// ─── Implementation ──────────────────────────────────────────────

export function createHttpGammaAdapter({
  gammaUrl,
}: HttpGammaAdapterDeps): HttpGammaAdapter {
  return {
    async fetchVolume(conditionIds: string[]): Promise<Map<string, number>> {
      if (conditionIds.length === 0) return new Map();

      // Migrated to /markets/keyset (April 10 2026 deprecation notice).
      // Differences vs the legacy /markets endpoint:
      //   - parameter renamed `conditionId` → `condition_ids` (snake plural)
      //   - response is wrapped: `{ markets: [...], next_cursor? }` not a bare array
      //   - `offset` is rejected; pagination uses `after_cursor` / `next_cursor`
      // We typically pass a handful of IDs so a single page suffices, but we
      // paginate defensively in case a caller passes >limit IDs.
      const result = new Map<string, number>();
      let cursor: string | undefined;
      const SAFETY_PAGES = 10;
      for (let i = 0; i < SAFETY_PAGES; i++) {
        const params = new URLSearchParams();
        for (const id of conditionIds) params.append("condition_ids", id);
        params.set("limit", String(FETCH_LIMIT));
        if (cursor !== undefined) params.set("after_cursor", cursor);

        const res = await fetch(`${gammaUrl}/markets/keyset?${params.toString()}`);
        if (!res.ok) return result; // non-fatal — missing volume is fine

        const page = parseKeysetPage(await res.json());
        for (const raw of page.items) {
          const parsed = gammaRawSchema.safeParse(raw);
          if (!parsed.success) continue;
          result.set(parsed.data.conditionId, parsed.data.volume24hr ?? 0);
        }
        if (page.nextCursor === undefined) break;
        cursor = page.nextCursor;
      }
      return result;
    },

    async fetchClobLike(conditionIds: string[]): Promise<Map<string, GammaClobLikeMarket>> {
      const result = new Map<string, GammaClobLikeMarket>();
      if (conditionIds.length === 0) return result;

      // Chunk to keep individual URLs comfortably under typical proxy limits.
      // Empirically the Gamma keyset endpoint accepts at least 100 condition_ids
      // per request; we chunk at 100 as a defensive ceiling. Each chunk still
      // paginates internally if Gamma decides to split the response.
      const CHUNK = 100;
      for (let i = 0; i < conditionIds.length; i += CHUNK) {
        const chunk = conditionIds.slice(i, i + CHUNK);
        let cursor: string | undefined;
        const SAFETY_PAGES = 10;

        for (let p = 0; p < SAFETY_PAGES; p++) {
          const params = new URLSearchParams();
          for (const id of chunk) params.append("condition_ids", id);
          params.set("limit", String(FETCH_LIMIT));
          if (cursor !== undefined) params.set("after_cursor", cursor);

          const res = await fetch(`${gammaUrl}/markets/keyset?${params.toString()}`);
          if (!res.ok) {
            // Non-fatal: missing entries fall through to the CLOB fallback.
            return result;
          }

          const page = parseKeysetPage(await res.json());
          for (const raw of page.items) {
            const parsed = gammaRawSchema.safeParse(raw);
            if (!parsed.success) continue;
            const m = parsed.data;

            // Resolve YES/NO tokens. Try by name first; fall back to first/second
            // token for match markets where outcomes are team/player names.
            // Same precedence as ClobMarket / RewardMarket so downstream logic
            // remains source-of-truth-agnostic.
            const yesIdx = m.outcomes.findIndex((o) => o.toLowerCase() === "yes");
            const noIdx = m.outcomes.findIndex((o) => o.toLowerCase() === "no");
            const yesTokenId =
              (yesIdx !== -1 ? m.clobTokenIds[yesIdx] : m.clobTokenIds[0]) ?? undefined;
            const noTokenId =
              (noIdx !== -1 ? m.clobTokenIds[noIdx] : m.clobTokenIds[1]) ?? undefined;

            const names = deriveOutcomeNames(m);
            result.set(m.conditionId, {
              conditionId: m.conditionId,
              gameStartTime: m.gameStartTime ?? null,
              // Tournament/season-winner markets carry endDateIso (formal
              // resolution date) but no gameStartTime. The scanner uses
              // resolveMarketDeadline() to fall back here so they pass the
              // no_event_schedule filter. Gamma's `endDateIso` field maps
              // directly onto our `endDateIso` so no transform needed.
              endDateIso: m.endDateIso !== undefined && m.endDateIso !== "" ? m.endDateIso : null,
              yesTokenId,
              noTokenId,
              negRisk: m.negRisk ?? false,
              negRiskMarketId: m.negRiskMarketID ?? null,
              tickSize: m.orderPriceMinTickSize ?? 0.01,
              // Gamma does not expose the explicit maker fee rate; default to
              // 0 because LP reward markets are universally 0 bps maker on
              // Polymarket. The field is kept in the type for ClobMarket
              // structural compatibility.
              makerFeeRate: 0,
              minOrderSize: m.orderMinSize ?? 5,
              title: deriveTitle(m),
              // Prefer the PARENT event's slug — that's the URL Polymarket
              // routes /event/<slug> against. The market's own `slug` is the
              // per-row identifier inside a multi-market event (e.g. the AL
              // Central Champion event has one row per team) and does NOT
              // resolve to a working frontend route. For binary YES/NO
              // markets that aren't grouped under a multi-market event, the
              // event slug usually equals the market slug, so the fallback
              // matches the legacy behaviour. http-rewards.ts already reads
              // event_slug from the rewards endpoint directly; this fix
              // brings the Gamma path (used by orphan recovery + scanner
              // enrichment) to parity. Reproducer: Detroit Tigers AL Central
              // — market slug `will-detroit-tigers-win-the-2026-al-central-title`
              // 404s, event slug `mlb-2026-al-central-champion` resolves.
              eventSlug: m.events?.[0]?.slug ?? m.slug ?? "",
              outcomeYes: names.yes,
              outcomeNo: names.no,
            });
          }
          if (page.nextCursor === undefined) break;
          cursor = page.nextCursor;
        }
      }

      return result;
    },

    async fetchMarkets(): Promise<HttpGammaFetchResult> {
      // Migrated to /markets/keyset. The keyset endpoint does NOT document an
      // `active` filter (only `closed`), so we apply the active=true filter
      // in code by checking parsed.data.active. This preserves prior behaviour.
      const markets: GammaMarket[] = [];
      let parseErrors = 0;
      let cursor: string | undefined;
      const SAFETY_PAGES = 20;   // 20 × 500 = 10k markets — well above active set

      for (let i = 0; i < SAFETY_PAGES; i++) {
        const params = new URLSearchParams({
          closed: "false",
          order: "volume24hr",
          ascending: "false",
          limit: String(FETCH_LIMIT),
        });
        if (cursor !== undefined) params.set("after_cursor", cursor);

        const url = `${gammaUrl}/markets/keyset?${params.toString()}`;
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`Gamma API error: ${String(res.status)} ${res.statusText}`);
        }

        const page = parseKeysetPage(await res.json());
        for (const raw of page.items) {
          const parsed = gammaRawSchema.safeParse(raw);
          if (!parsed.success) {
            parseErrors++;
            continue;
          }
          // Apply the active=true filter that we used to push into the query
          // string. The keyset endpoint doesn't accept it as a query param.
          if (parsed.data.active !== true) continue;
          const enriched = enrichMarket(parsed.data);
          if (enriched === null) {
            parseErrors++;
            continue;
          }
          markets.push(enriched);
        }
        if (page.nextCursor === undefined) break;
        cursor = page.nextCursor;
      }

      return { markets, parseErrors };
    },
  };
}

/**
 * Parse a `/markets/keyset` response into items + optional next cursor.
 *
 * Spec (https://docs.polymarket.com/api-reference/markets/list-markets-keyset-pagination):
 *   { "markets": [...], "next_cursor": "..." }
 *   `next_cursor` is "Present only when the number of returned markets equals
 *   the effective limit. Omitted on the last page."
 *
 * We tolerate a bare-array response too as a defensive fallback in case the
 * legacy shape leaks through during the deprecation window.
 */
function parseKeysetPage(json: unknown): { items: unknown[]; nextCursor: string | undefined } {
  if (Array.isArray(json)) {
    return { items: json, nextCursor: undefined };
  }
  if (json !== null && typeof json === "object") {
    const obj = json as Record<string, unknown>;
    const items = Array.isArray(obj["markets"]) ? obj["markets"] : [];
    const cursor = obj["next_cursor"];
    return {
      items,
      nextCursor: typeof cursor === "string" && cursor !== "" ? cursor : undefined,
    };
  }
  return { items: [], nextCursor: undefined };
}
