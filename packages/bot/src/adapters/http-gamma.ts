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
};

// ─── Implementation ──────────────────────────────────────────────

export function createHttpGammaAdapter({
  gammaUrl,
}: HttpGammaAdapterDeps): HttpGammaAdapter {
  return {
    async fetchVolume(conditionIds: string[]): Promise<Map<string, number>> {
      if (conditionIds.length === 0) return new Map();

      // Gamma supports repeated `conditionId` params for batch lookup.
      // URLSearchParams.append handles the repeated-key encoding for us.
      const params = new URLSearchParams();
      for (const id of conditionIds) params.append("conditionId", id);

      const url = `${gammaUrl}/markets?${params.toString()}`;
      const res = await fetch(url);
      if (!res.ok) return new Map(); // non-fatal — missing volume is fine

      const json: unknown = await res.json();
      if (!Array.isArray(json)) return new Map();

      const result = new Map<string, number>();
      for (const raw of json) {
        const parsed = gammaRawSchema.safeParse(raw);
        if (!parsed.success) continue;
        result.set(parsed.data.conditionId, parsed.data.volume24hr ?? 0);
      }
      return result;
    },

    async fetchMarkets(): Promise<HttpGammaFetchResult> {
      const params = new URLSearchParams({
        active: "true",
        closed: "false",
        order: "volume24hr",
        ascending: "false",
        limit: String(FETCH_LIMIT),
      });

      const url = `${gammaUrl}/markets?${params.toString()}`;
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`Gamma API error: ${String(res.status)} ${res.statusText}`);
      }

      const json: unknown = await res.json();
      if (!Array.isArray(json)) {
        throw new Error("Expected array response from /markets");
      }

      const markets: GammaMarket[] = [];
      let parseErrors = 0;
      for (const raw of json) {
        const parsed = gammaRawSchema.safeParse(raw);
        if (!parsed.success) {
          parseErrors++;
          continue;
        }
        const enriched = enrichMarket(parsed.data);
        if (enriched === null) {
          parseErrors++;
          continue;
        }
        markets.push(enriched);
      }

      return { markets, parseErrors };
    },
  };
}
