import type {
  ChainAdapter,
  SignOrderParams,
  SignedOrder,
} from "../../adapters/chain";
import type { TokenId } from "../../domain/market";
import type { LogAdapter } from "../../domain/log";

// ─── Dependencies ────────────────────────────────────────────────

export type DryRunChainAdapterDeps = {
  real: ChainAdapter;
  startingUsdcBalance: number;
  log: LogAdapter;
};

// ─── Extended type ──────────────────────────────────────────────

export type DryRunChainAdapter = ChainAdapter & {
  /** Adjust the virtual USDC balance (positive = credit, negative = debit). */
  adjustBalance(delta: number): void;
  /** Adjust a virtual token balance (positive = acquired, negative = consumed). */
  adjustTokenBalance(tokenId: TokenId, delta: number): void;
  /** Current virtual USDC balance. */
  readonly virtualUsdcBalance: number;
};

// ─── Factory ─────────────────────────────────────────────────────

/**
 * Wraps a real ChainAdapter for dry-run mode.
 *
 * All balances are fully virtual in paper trading:
 *   - getTokenBalance returns virtual token balances (start at 0, adjusted
 *     by fills via adjustTokenBalance, pre-seeded from DB on restart).
 *   - getUsdcBalance returns a virtual balance starting at startingUsdcBalance.
 *
 * Mutation methods (signOrder) return synthetic responses without
 * spending gas or touching the chain.
 */
export function createDryRunChainAdapter({
  real,
  startingUsdcBalance,
  log,
}: DryRunChainAdapterDeps): DryRunChainAdapter {
  let virtualBalance = startingUsdcBalance;
  const virtualTokenBalances = new Map<TokenId, number>();

  log.info({ startingUsdcBalance }, "[DRY-RUN] Virtual USDC balance initialized");

   
  async function signOrder(params: SignOrderParams): Promise<SignedOrder> {
    // v2 — 11 signed fields + wire-only `expiration`. taker / nonce /
    // feeRateBps are gone entirely. Synthetic for dry-run (never hits
    // the wire).
    return {
      salt: 0,
      maker: real.address,
      signer: real.address,
      tokenId: params.tokenId,
      makerAmount: "0",
      takerAmount: "0",
      side: params.side,
      signatureType: 0,
      timestamp: Date.now().toString(),
      metadata: "0x0000000000000000000000000000000000000000000000000000000000000000",
      builder: "0x0000000000000000000000000000000000000000000000000000000000000000",
      expiration: "0",
      signature: "0x0",
    };
  }

  function adjustBalance(delta: number): void {
    virtualBalance += delta;
    log.debug(
      { delta, newBalance: virtualBalance },
      "[DRY-RUN] Virtual USDC balance adjusted",
    );
  }

  function adjustTokenBalance(tokenId: TokenId, delta: number): void {
    const current = virtualTokenBalances.get(tokenId) ?? 0;
    const updated = Math.max(0, current + delta);
    virtualTokenBalances.set(tokenId, updated);
    log.debug(
      { tokenId: tokenId.slice(0, 10), delta, newBalance: updated },
      "[DRY-RUN] Virtual token balance adjusted",
    );
  }

  return {
    address: real.address,
    signatureType: real.signatureType,
    signL1Headers: (nonce) => real.signL1Headers(nonce),
    signOrder,
    // Return virtual token balances — paper trading positions are fully
    // simulated and should not read real on-chain balances.
     
    getTokenBalance: async (tokenId) => virtualTokenBalances.get(tokenId) ?? 0,
     
    getUsdcBalance: async () => virtualBalance,
    // Paper trading: simulate a healthy MATIC balance so startup checks pass.
     
    getNativeBalance: async () => 1.0,
    // Paper trading: approvals are no-ops — no real transactions are sent.

    ensureUsdcApproved: async (_requiredUsdc: number) => ({ ctfApproved: false, negRiskApproved: false }),
    // Paper trading: the virtual balance starts at totalCapital so the
    // wrap step is always a no-op. Report finalPusdBalance from the
    // current virtual balance so the startup log shows a coherent number.

    ensurePusdBalance: async (_requiredUsdc: number) => ({ wrappedAmount: 0, finalPusdBalance: virtualBalance }),
    adjustBalance,
    adjustTokenBalance,
    get virtualUsdcBalance() {
      return virtualBalance;
    },
  };
}
