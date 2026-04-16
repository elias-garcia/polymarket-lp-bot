import type { HttpDataApiAdapter, UserPosition } from "../adapters/http-data-api";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { LogAdapter } from "../domain/log";
import type { OpenPosition } from "../domain/position";
import type { TokenId } from "../domain/market";

/**
 * Position Reconciler — rebuild `state.openPositions` at boot.
 *
 * The data-api reports on-chain token balances (the authoritative inventory).
 * To turn each row into a signable `OpenPosition`, the unwind engine needs
 * `negRisk` and `makerFeeRate` so it can sign the right EIP-712 struct and
 * embed the correct fee bps. `negRisk` is present on the data-api row; we
 * look up `makerFeeRate` from `clob.getMarket(conditionId)`.
 *
 * Strict policy:
 *   - A position we cannot enrich (CLOB getMarket failed, or the CLOB's
 *     `negRisk` disagrees with the data-api's `negativeRisk`) is DROPPED and
 *     logged. The unwind engine never sees an entry signed with a guessed
 *     fee or an uncertain negRisk flag — a bad sig would be rejected by the
 *     exchange anyway, and silently substituting a zero fee could cost USDC.
 *
 *   - Positions where `outcomeIndex !== 0` (i.e. we somehow ended up holding
 *     the NO side) are kept but flagged — the LP strategy only BUYs YES, so
 *     this would indicate external activity or a bug. The unwind engine can
 *     still dump them since it is token-agnostic.
 */

export type ReconcilePositionsDeps = Readonly<{
  dataApi: HttpDataApiAdapter;
  clob: HttpClobAdapter;
  log: LogAdapter;
  /** Wallet address to look up positions for (proxy wallet in proxy mode, EOA otherwise). */
  walletAddress: string;
  /** Injectable "now" for tests — defaults to `new Date()`. */
  now?: () => Date;
}>;

export async function reconcilePositions(
  { dataApi, clob, log, walletAddress, now = () => new Date() }: ReconcilePositionsDeps,
): Promise<Record<TokenId, OpenPosition>> {
  log.info({ walletAddress }, "Position reconciler: fetching on-chain positions from data-api");

  const raw = await dataApi.fetchUserPositions(walletAddress);

  if (raw.length === 0) {
    log.info({}, "Position reconciler: wallet holds no positions");
    return {};
  }

  // Enrich all positions in parallel. Per-call failures drop that position
  // but do not abort the whole reconcile — the unwind engine can still
  // operate on whatever we successfully verified.
  const enriched = await Promise.all(raw.map((p) => enrichOne(p, clob, log, now)));

  const openPositions: Record<TokenId, OpenPosition> = {};
  for (const entry of enriched) {
    if (entry === undefined) continue;
    // Guard: if two rows report the same tokenId (shouldn't happen — data-api
    // aggregates by (user, asset)) we keep the first and log the collision.
    if (openPositions[entry.tokenId] !== undefined) {
      log.warn(
        { tokenId: entry.tokenId, marketId: entry.marketId },
        "Position reconciler: duplicate tokenId in data-api response — keeping first",
      );
      continue;
    }
    openPositions[entry.tokenId] = entry;
  }

  log.info(
    {
      walletAddress,
      apiRows: raw.length,
      enriched: Object.keys(openPositions).length,
      dropped: raw.length - Object.keys(openPositions).length,
    },
    "Position reconciler: openPositions hydrated",
  );

  return openPositions;
}

async function enrichOne(
  raw: UserPosition,
  clob: HttpClobAdapter,
  log: LogAdapter,
  now: () => Date,
): Promise<OpenPosition | undefined> {
  const { marketId, tokenId, size, avgPrice, negRisk: apiNegRisk, outcome, outcomeIndex } = raw;

  const result = await clob.getMarket(marketId);
  if (!result.ok) {
    log.warn(
      { marketId, tokenId, error: result.error },
      "Position reconciler: dropping position — CLOB getMarket failed",
    );
    return undefined;
  }

  const clobMarket = result.market;

  // Sanity check: CLOB and data-api must agree on negRisk. A mismatch is a
  // strong signal that metadata is stale or the position row is malformed,
  // and either way we cannot know which flag to sign with.
  if (clobMarket.negRisk !== apiNegRisk) {
    log.error(
      {
        marketId,
        tokenId,
        clobNegRisk: clobMarket.negRisk,
        dataApiNegRisk: apiNegRisk,
      },
      "Position reconciler: dropping position — negRisk flag mismatch between CLOB and data-api",
    );
    return undefined;
  }

  // Log (but don't drop) if we're holding something other than outcomeIndex 0.
  // The bot only buys YES — a NO holding means external activity.
  if (outcomeIndex !== 0) {
    log.warn(
      { marketId, tokenId, outcome, outcomeIndex },
      "Position reconciler: holding non-YES outcome — unwinding anyway",
    );
  }

  const timestamp = now();
  return {
    marketId,
    tokenId,
    negRisk: clobMarket.negRisk,
    makerFeeRate: clobMarket.makerFeeRate,
    tickSize: clobMarket.tickSize,
    minOrderSize: clobMarket.minOrderSize,
    size,
    avgFillPrice: avgPrice,
    // data-api doesn't expose per-fill timestamps. Using boot time is fine
    // since the unwind engine doesn't drive decisions off these fields —
    // they exist for dashboards and event logging only.
    firstFilledAt: timestamp,
    lastFilledAt: timestamp,
  };
}
