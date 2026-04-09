/**
 * Domain type for a market discovered via the Gamma API.
 *
 * This is a plain TypeScript type — no Zod, no parsing logic.
 * Parsing and enrichment from raw API JSON lives in adapters/http-gamma.ts.
 * Scoring, filtering, and parameter estimation live in pure/market-scoring.ts.
 *
 * All fields are fully resolved: no nullables that need `?? 0` guards,
 * no parallel arrays to index into, no raw question strings to format.
 * The adapter does all of that before constructing this type.
 */

export type GammaMarket = Readonly<{
  // ─── Identity ──────────────────────────────────────────────────
  conditionId: string;
  title: string;
  slug: string;

  // ─── Token Mapping (resolved from parallel outcomes/clobTokenIds) ─
  yesTokenId: string;
  noTokenId: string;

  // ─── Market State Flags ────────────────────────────────────────
  active: boolean;
  closed: boolean;
  negRisk: boolean;
  negRiskMarketID: string | null;
  negRiskOther: boolean;
  acceptingOrders: boolean;
  enableOrderBook: boolean;

  // ─── Market Data (defaults applied, non-nullable) ─────────────
  volume24h: number;
  liquidity: number;
  midpoint: number;
  nativeSpread: number;
  bestBid: number;
  bestAsk: number;

  // ─── Time ─────────────────────────────────────────────────────
  endDateIso: string | null;
  daysUntilResolution: number | null;

  // ─── Rewards ──────────────────────────────────────────────────
  rewardsMinSize: number;
  rewardsMaxSpread: number;

  // ─── Order Constraints ────────────────────────────────────────
  orderPriceMinTickSize: number;
  orderMinSize: number;
}>;
