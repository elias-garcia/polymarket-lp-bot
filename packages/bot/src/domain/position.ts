import type { MarketId, TokenId } from "./market";

/**
 * An open long position in a single outcome token.
 *
 * The LP bot is BUY-only, so every open position is a YES holding acquired
 * when a resting BUY order was filled. Positions live in `state.openPositions`
 * keyed by tokenId — decoupled from `marketConfigs` so a market can rotate out
 * (or be scrubbed from configs) without us losing track of what we hold.
 *
 * The unwind engine consumes these entries: every tick it iterates positions
 * whose size exceeds dust, signs a FAK SELL, and emits `position:dumped` with
 * the actually-matched size so the reducer can subtract.
 *
 * All fields required to sign the unwind FAK are captured at open time, so
 * the unwind engine never has to look back at `marketConfigs` (which may have
 * dropped the market by then).
 */
export type OpenPosition = Readonly<{
  /** conditionId — for logging, routing, and dashboard grouping. */
  marketId: MarketId;
  /** The outcome token we hold (always the YES side for this bot). */
  tokenId: TokenId;
  /** negRisk flag, needed to sign the correct EIP-712 order struct. */
  negRisk: boolean;
  /** Maker fee rate in bps, captured at fill time (used for FAK signing). */
  makerFeeRate: number;
  /**
   * Price tick size (e.g. 0.01 or 0.001), captured at fill time. The unwind
   * engine snaps the dump price UP to this grid — a hardcoded 0.01 ceil
   * would get exotic-tick markets silently rejected by the exchange.
   */
  tickSize: number;
  /**
   * Exchange minimum order size in tokens (e.g. 5), captured at fill time.
   * Used as the per-position dust threshold: once the remaining size falls
   * below this floor the position is dropped from `openPositions` because
   * the exchange would reject any further FAK SELL on it anyway.
   */
  minOrderSize: number;
  /** Current outstanding size. Drops to ~0 as the unwind engine dumps. */
  size: number;
  /** Weighted average fill price across all partial fills that opened this position. */
  avgFillPrice: number;
  /** Timestamp of the first fill that opened the position. */
  firstFilledAt: Date;
  /** Timestamp of the most recent fill that added to the position. */
  lastFilledAt: Date;
}>;
