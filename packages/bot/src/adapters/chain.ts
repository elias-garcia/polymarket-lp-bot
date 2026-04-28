import {
  createWalletClient,
  createPublicClient,
  http,
  erc20Abi,
  maxUint256,
} from "viem";
import { polygon } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import type { TokenId } from "../domain/market";
import type { ChainConfig } from "../domain/config";
import type { Env } from "../domain/env";

// ─── ABIs ────────────────────────────────────────────────────────

/**
 * Minimal CTF (Conditional Tokens Framework) ABI.
 * - balanceOf: ERC-1155 token balance query
 * - isApprovedForAll: check if an operator can transfer tokens on behalf of owner
 * - setApprovalForAll: grant operator permission to transfer all tokens
 */
const ctfAbi = [
  {
    inputs: [
      { name: "account", type: "address" },
      { name: "id", type: "uint256" },
    ],
    name: "balanceOf",
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { name: "account", type: "address" },
      { name: "operator", type: "address" },
    ],
    name: "isApprovedForAll",
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { name: "operator", type: "address" },
      { name: "approved", type: "bool" },
    ],
    name: "setApprovalForAll",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
] as const;

/**
 * CollateralOnramp ABI — `wrap(asset, to, amount)` mints pUSD 1:1 from
 * USDC.e. Used at startup to top up the trading wallet's pUSD balance
 * when it falls below `orderSizing.totalCapital`. The contract pulls
 * USDC.e from `msg.sender`, so the caller must approve the onramp
 * address to spend USDC.e first.
 */
const collateralOnrampAbi = [
  {
    inputs: [
      { name: "_asset", type: "address" },
      { name: "_to", type: "address" },
      { name: "_amount", type: "uint256" },
    ],
    name: "wrap",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
] as const;

// ─── Chain Adapter Interface ──────────────────────────────────────

export type ChainAdapter = {
  /** The signature type used for this wallet: 0=EOA, 1=Magic proxy, 2=Gnosis Safe proxy. */
  readonly signatureType: number;
  /** The wallet address derived from the private key. */
  readonly address: string;

  /** Sign L1 EIP-712 auth headers for CLOB credential derivation. */
  signL1Headers(nonce: number): Promise<Record<string, string>>;

  /** Get the on-chain CTF (ERC-1155) balance for a specific token ID. */
  getTokenBalance(tokenId: TokenId): Promise<number>;

  /**
   * Get the on-chain pUSD balance for this wallet (the v2 collateral).
   * Field is named `getUsdcBalance` for v1 backward-compat with the rest
   * of the bot — the underlying token is `chainConfig.collateral.address`,
   * which is pUSD on v2.
   */
  getUsdcBalance(): Promise<number>;

  /**
   * Verify the trading wallet's pUSD balance covers the configured
   * trading capital, topping up from USDC.e if necessary.
   *
   * **EOA mode (write):** if pUSD balance is short, approves the
   * CollateralOnramp once (`approve(maxUint256)`) and calls
   * `wrap(USDC.e, wallet, deficit)` to mint the missing pUSD. Throws if
   * USDC.e + pUSD < requiredUsdc.
   *
   * **Proxy mode (read-only):** the bot has no signing rights for the
   * Gnosis Safe / Magic proxy and cannot send `wrap()` on its behalf.
   * Just reads the proxy's pUSD balance and short-circuits to a no-op
   * if covered, throws with operator instructions if short. Operators
   * must wrap manually via Polymarket's web UI ("Enable Trading") or
   * via a Safe transaction batch.
   *
   * Called at startup before `ensureUsdcApproved`. Returns the amount
   * of pUSD newly minted (0 in proxy mode, or 0 in EOA mode if already
   * covered) and the post-call pUSD balance.
   */
  ensurePusdBalance(requiredUsdc: number): Promise<{ wrappedAmount: number; finalPusdBalance: number }>;

  /**
   * Get the native MATIC balance for the trading wallet, in MATIC units.
   * Used at startup to verify there is enough gas for on-chain operations.
   */
  getNativeBalance(): Promise<number>;

  /**
   * Ensure the v2 Exchange contracts have sufficient pUSD spending allowance
   * + outcome-token transfer approval. Called once at startup, after
   * `ensurePusdBalance`.
   *
   * **EOA mode (write):** if any allowance is short, submits
   * `approve(spender, maxUint256)` for pUSD and/or `setApprovalForAll`
   * for the CTF outcome tokens, against both the CTF Exchange and the
   * NegRisk CTF Exchange.
   *
   * **Proxy mode (read-only):** the bot has no signing rights for the
   * Safe and cannot send approval txs on its behalf. Reads all four
   * allowances (CTF Exchange + NegRisk × {pUSD, CTF}) and throws with
   * a clear list of missing approvals if anything is short. The
   * operator must complete Polymarket's "Enable Trading" flow first.
   *
   * `requiredUsdc` should be `config.orderSizing.totalCapital` so a stale
   * partial allowance from a previous exact-amount approve is caught.
   *
   * Returns a summary of which approvals were sent (always
   * `{ false, false }` in proxy mode since no txs are sent).
   */
  ensureUsdcApproved(requiredUsdc: number): Promise<{ ctfApproved: boolean; negRiskApproved: boolean }>;

  /** Sign an EIP-712 order for the CTF Exchange. */
  signOrder(params: SignOrderParams): Promise<SignedOrder>;
};

// ─── EIP-712 Constants ───────────────────────────────────────────

const CLOB_AUTH_DOMAIN = {
  name: "ClobAuthDomain",
  version: "1",
  chainId: polygon.id, // 137
} as const;

const CLOB_AUTH_TYPES = {
  ClobAuth: [
    { name: "address", type: "address" },
    { name: "timestamp", type: "string" },
    { name: "nonce", type: "uint256" },
    { name: "message", type: "string" },
  ],
} as const;

const ATTEST_MESSAGE = "This message attests that I control the given wallet";

// ─── EIP-712 Order Signing Constants ────────────────────────────

/**
 * v2 Order struct (April 28 2026 cutover).
 *
 * The v2 Exchange contract semantically drops `taker`, `expiration`,
 * `nonce`, and `feeRateBps` — but they remain part of the signed struct
 * for ABI compatibility and are zeroed out in the message. The new
 * fields (`timestamp`, `metadata`, `builder`) are appended at the end.
 *
 *   • `timestamp` — order creation time in milliseconds. Replaces
 *     `nonce` for per-address uniqueness (NOT an expiration). The v2
 *     contract uses this to detect duplicate orders from the same
 *     maker.
 *   • `metadata` — bytes32. The docs describe this only as "bytes32"
 *     with no further explanation; the canonical sample shows
 *     `0x000…000` for standard orders. We pass zero.
 *   • `builder` — bytes32. Builder-attribution code, embedded in the
 *     signed order (replacing the v1 `POLY_BUILDER_*` HMAC headers).
 *     Zero unless we have a builder code; we don't.
 */
/**
 * v2 Order struct — 11 fields. Verified against Polymarket's official
 * `clob-client-v2` SDK (src/order-utils/model/ctfExchangeV2TypedData.ts):
 *
 *   salt, maker, signer, tokenId, makerAmount, takerAmount,
 *   side, signatureType, timestamp, metadata, builder
 *
 * v1 fields `taker`, `expiration`, `nonce`, and `feeRateBps` are
 * **removed entirely from the signed struct** (not zeroed-and-kept as
 * the migration docs initially suggested). `expiration` survives in the
 * wire body for GTD-order metadata but is NOT part of the EIP-712 hash.
 */
const ORDER_TYPES = {
  Order: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "makerAmount", type: "uint256" },
    { name: "takerAmount", type: "uint256" },
    { name: "side", type: "uint8" },
    { name: "signatureType", type: "uint8" },
    { name: "timestamp", type: "uint256" },
    { name: "metadata", type: "bytes32" },
    { name: "builder", type: "bytes32" },
  ],
} as const;

/** bytes32 zero — used for `metadata` and `builder` on standard orders. */
const ZERO_BYTES32 =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

// ─── Order Signing Types ────────────────────────────────────────

export type SignOrderParams = Readonly<{
  tokenId: TokenId;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  negRisk: boolean;
  feeRateBps?: number;
}>;

/**
 * v2 signed-order wire body. Mirrors `SignedOrderV2` from Polymarket's
 * official `clob-client-v2` SDK:
 *
 *   salt, maker, signer, tokenId, makerAmount, takerAmount, side,
 *   signatureType, timestamp, metadata, builder, expiration, signature
 *
 * The first 11 fields (through `builder`) are the EIP-712 signed hash.
 * `expiration` is wire-only (for GTD orders); we always send "0" for
 * GTC. `signature` is the EIP-712 sig over those 11 fields.
 *
 * v1 fields `taker`, `nonce`, `feeRateBps` are dropped entirely.
 */
export type SignedOrder = Readonly<{
  salt: number;
  maker: string;
  signer: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  side: "BUY" | "SELL";
  signatureType: number;
  timestamp: string;
  metadata: string;
  builder: string;
  expiration: string;
  signature: string;
}>;

// ─── Dependencies ─────────────────────────────────────────────────

export type ChainAdapterDeps = {
  env: Env;
  chainConfig: ChainConfig;
};

/**
 * Create a chain adapter for on-chain operations and L1 signing.
 *
 * Owns the wallet private key and wallet client, providing:
 * - L1 EIP-712 signature headers for CLOB credential derivation
 * - On-chain reads (token balances) via publicClient
 * - USDC approval for CTF Exchange contracts
 *
 * All contract addresses and decimals come from `chainConfig`
 * so nothing is hardcoded in the adapter.
 */
export function createChainAdapter({ env, chainConfig }: ChainAdapterDeps): ChainAdapter {
  const account = privateKeyToAccount(env.PRIVATE_KEY);
  const client = createWalletClient({
    account,
    chain: polygon,
    transport: http(env.RPC_URL),
  });
  const publicClient = createPublicClient({
    chain: polygon,
    transport: http(env.RPC_URL),
    batch: { multicall: true },
  });

  // ─── Order Signing Helpers ──────────────────────────────────────

  // Match the official Polymarket clob-client: a plain JS number used both
  // for the EIP-712 message (cast to BigInt there) and the JSON payload.
  // A 128-bit BigInt string is rejected by the API as an invalid payload.
  function generateSalt(): number {
    return Math.round(Math.random() * Date.now());
  }

  function calculateAmounts(
    price: number,
    size: number,
    side: "BUY" | "SELL",
    decimals: number,
  ): { makerAmount: bigint; takerAmount: bigint } {
    const scale = 10 ** decimals;
    if (side === "BUY") {
      // BUY: maker pays USDC (price × size), receives tokens (size)
      return {
        makerAmount: BigInt(Math.round(price * size * scale)),
        takerAmount: BigInt(Math.round(size * scale)),
      };
    }
    // SELL: maker pays tokens (size), receives USDC (price × size)
    return {
      makerAmount: BigInt(Math.round(size * scale)),
      takerAmount: BigInt(Math.round(price * size * scale)),
    };
  }

  /** Read on-chain CTF (ERC-1155) balance for a token, returned in human units. */
  async function getTokenBalance(tokenId: TokenId): Promise<number> {
    // In proxy mode the CTF tokens are held by the proxy wallet, not the EOA.
    const balanceAddress = env.PROXY_WALLET_ADDRESS ?? account.address;
    const balance = await publicClient.readContract({
      address: chainConfig.contracts.ctf,
      abi: ctfAbi,
      functionName: "balanceOf",
      args: [balanceAddress, BigInt(tokenId)],
    });

    return Number(balance) / 10 ** chainConfig.collateral.decimals;
  }

  // 0 = EOA (no proxy), 2 = Gnosis Safe proxy (used by all Polymarket web wallets).
  const walletSignatureType = env.PROXY_WALLET_ADDRESS !== undefined ? 2 : 0;

  return {
    address: account.address,
    signatureType: walletSignatureType,

    async signL1Headers(nonce) {
      const timestamp = Math.floor(Date.now() / 1000);

      const signature = await client.signTypedData({
        domain: CLOB_AUTH_DOMAIN,
        types: CLOB_AUTH_TYPES,
        primaryType: "ClobAuth",
        message: {
          address: account.address,
          timestamp: timestamp.toString(),
          nonce: BigInt(nonce),
          message: ATTEST_MESSAGE,
        },
      });

      return {
        POLY_ADDRESS: account.address,
        POLY_SIGNATURE: signature,
        POLY_TIMESTAMP: timestamp.toString(),
        POLY_NONCE: nonce.toString(),
      };
    },

    getTokenBalance,

    async signOrder(params: SignOrderParams): Promise<SignedOrder> {
      const { contracts } = chainConfig;
      const verifyingContract = params.negRisk
        ? contracts.negRiskCtfExchange
        : contracts.ctfExchange;

      // v2 EIP-712 exchange domain. The Exchange domain version bumped
      // from "1" to "2" with the April 28 2026 cutover; the
      // `verifyingContract` simultaneously moved to the v2 deployment
      // (see config.ts). The L1 `ClobAuthDomain` (used by
      // `signL1Headers` above) is unchanged — it stays at version "1".
      const domain = {
        name: "Polymarket CTF Exchange",
        version: "2",
        chainId: polygon.id,
        verifyingContract,
      } as const;

      const salt = generateSalt();
      const sideNum = params.side === "BUY" ? 0 : 1;
      const { makerAmount, takerAmount } = calculateAmounts(
        params.price,
        params.size,
        params.side,
        chainConfig.collateral.decimals,
      );
      // feeRateBps is gone from the v2 Order struct entirely (fees are
      // collected on-chain at match time using the market's operator-
      // configured base rate). Callers may still pass `params.feeRateBps`
      // for forward-compat but it's silently dropped.

      // Signature types (Polymarket CLOB spec, unchanged in v2):
      //   0 = EOA              — maker = signer = EOA, no proxy
      //   1 = POLY_PROXY       — Magic / email wallets (custom non-Gnosis-Safe proxy)
      //   2 = POLY_GNOSIS_SAFE — MetaMask / Rainbow / Coinbase (1-of-1 Gnosis Safe proxy)
      //
      // When PROXY_WALLET_ADDRESS is set, maker = proxy and signer = EOA.
      const proxyAddress = env.PROXY_WALLET_ADDRESS;
      const maker = proxyAddress ?? account.address;
      const signatureType = walletSignatureType;

      // Capture the timestamp once so the EIP-712 message and the
      // returned wire payload agree on the same millisecond value. The
      // v2 Exchange uses `(maker, timestamp)` for per-address order
      // uniqueness, so a drift between sign-time and POST-time would
      // produce two different signed payloads for the same conceptual
      // order.
      const timestampMs = Date.now();

      // v2 signed message — 11 fields, in struct order. taker / expiration /
      // nonce / feeRateBps are NOT in the v2 EIP-712 hash (verified against
      // Polymarket's clob-client-v2 SDK). expiration is preserved in the
      // wire body for GTD-order metadata, see http-clob.ts.
      const message = {
        salt: BigInt(salt),
        maker,
        signer: account.address,
        tokenId: BigInt(params.tokenId),
        makerAmount,
        takerAmount,
        side: sideNum,  // EIP-712: uint8 (0=BUY, 1=SELL)
        signatureType,
        timestamp: BigInt(timestampMs),
        metadata: ZERO_BYTES32,
        builder: ZERO_BYTES32,
      };

      const signature = await client.signTypedData({
        domain,
        types: ORDER_TYPES,
        primaryType: "Order",
        message,
      });

      // v2 wire body — `expiration` survives outside the signed hash for
      // GTD support (we always pass "0" for GTC). taker / nonce /
      // feeRateBps are gone from both signed and wire bodies in v2.
      return {
        salt,
        maker,
        signer: account.address,
        tokenId: params.tokenId,
        makerAmount: makerAmount.toString(),
        takerAmount: takerAmount.toString(),
        side: params.side,   // JSON: "BUY" | "SELL" (Side is a string enum in the API)
        signatureType,
        timestamp: timestampMs.toString(),
        metadata: ZERO_BYTES32,
        builder: ZERO_BYTES32,
        expiration: "0",
        signature,
      };
    },

    async getUsdcBalance(): Promise<number> {
      // In proxy mode USDC is held by the proxy wallet, not the EOA.
      const balanceAddress = env.PROXY_WALLET_ADDRESS ?? account.address;
      const balance = await publicClient.readContract({
        address: chainConfig.collateral.address,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [balanceAddress],
      });
      return Number(balance) / 10 ** chainConfig.collateral.decimals;
    },

    async getNativeBalance(): Promise<number> {
      const balanceWei = await publicClient.getBalance({ address: account.address });
      // Convert from wei (18 decimals) to MATIC
      return Number(balanceWei) / 1e18;
    },

    async ensurePusdBalance(
      requiredUsdc: number,
    ): Promise<{ wrappedAmount: number; finalPusdBalance: number }> {
      const pusdAddress = chainConfig.collateral.address;       // pUSD (v2 collateral)
      const usdceAddress = chainConfig.usdce.address;            // USDC.e (legacy collateral)
      const onrampAddress = chainConfig.contracts.collateralOnramp;
      const pusdDecimals  = chainConfig.collateral.decimals;
      const usdceDecimals = chainConfig.usdce.decimals;

      // Proxy mode: the bot has no key for the Gnosis Safe and can't sign the
      // wrap tx itself. Read the proxy's pUSD balance directly; if it's
      // already covered, fall through silently. If short, fail loud with
      // instructions rather than letting ensureUsdcApproved fail later with
      // a less helpful message.
      const proxyAddress = env.PROXY_WALLET_ADDRESS;
      if (proxyAddress !== undefined) {
        const proxyPusdRaw = await publicClient.readContract({
          address: pusdAddress,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [proxyAddress],
        });
        const proxyPusdBalance = Number(proxyPusdRaw) / 10 ** pusdDecimals;
        if (proxyPusdBalance >= requiredUsdc) {
          return { wrappedAmount: 0, finalPusdBalance: proxyPusdBalance };
        }
        throw new Error(
          `Proxy wallet ${proxyAddress} has ${proxyPusdBalance.toFixed(2)} pUSD, ` +
          `below required ${requiredUsdc.toFixed(2)}. The bot cannot wrap from a proxy ` +
          `wallet — log in to Polymarket.com and complete the "Enable Trading" flow ` +
          `(or wrap manually via the CollateralOnramp at ${onrampAddress}) before restarting.`,
        );
      }

      // EOA mode: read both balances in parallel, decide what to do.
      const [pusdRaw, usdceRaw] = await Promise.all([
        publicClient.readContract({
          address: pusdAddress,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
        publicClient.readContract({
          address: usdceAddress,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
      ]);
      const pusdBalance  = Number(pusdRaw)  / 10 ** pusdDecimals;
      const usdceBalance = Number(usdceRaw) / 10 ** usdceDecimals;

      if (pusdBalance >= requiredUsdc) {
        return { wrappedAmount: 0, finalPusdBalance: pusdBalance };
      }

      const deficitFloat = requiredUsdc - pusdBalance;
      if (usdceBalance < deficitFloat) {
        throw new Error(
          `Insufficient collateral on wallet ${account.address}: ` +
          `${pusdBalance.toFixed(2)} pUSD + ${usdceBalance.toFixed(2)} USDC.e = ` +
          `${(pusdBalance + usdceBalance).toFixed(2)} total, need ${requiredUsdc.toFixed(2)}. ` +
          `Top up the wallet with at least ${(deficitFloat - usdceBalance).toFixed(2)} more ` +
          `USDC.e (or pUSD) before restarting.`,
        );
      }

      // Convert the deficit to USDC.e base units — that's what `wrap()` pulls
      // from msg.sender. The mint into pUSD is 1:1 enforced on-chain by the
      // onramp, so we don't need to compute the pUSD-side amount separately.
      // `Math.ceil` so floating-point truncation never leaves us 1 wei short.
      const deficitBaseUnits = BigInt(Math.ceil(deficitFloat * 10 ** usdceDecimals));

      // Step 1: ensure the onramp can pull USDC.e from us. Approve maxUint256
      // once so subsequent restarts skip this tx (matches ensureUsdcApproved
      // semantics for the v2 Exchange spenders).
      const onrampAllowance = await publicClient.readContract({
        address: usdceAddress,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, onrampAddress],
      });
      if (onrampAllowance < deficitBaseUnits) {
        const approveTx = await client.writeContract({
          address: usdceAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [onrampAddress, maxUint256],
        });
        await publicClient.waitForTransactionReceipt({ hash: approveTx });
      }

      // Step 2: call wrap(USDC.e, wallet, deficit). pUSD mints 1:1 to wallet.
      const wrapTx = await client.writeContract({
        address: onrampAddress,
        abi: collateralOnrampAbi,
        functionName: "wrap",
        args: [usdceAddress, account.address, deficitBaseUnits],
      });
      await publicClient.waitForTransactionReceipt({ hash: wrapTx });

      // Re-read pUSD so the caller sees the post-wrap state and the
      // downstream ensureUsdcApproved sanity check has fresh data.
      const finalRaw = await publicClient.readContract({
        address: pusdAddress,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
      const finalPusdBalance = Number(finalRaw) / 10 ** pusdDecimals;

      return {
        // wrappedAmount in human pUSD units (mint is 1:1 from USDC.e, so the
        // base-unit count is the same regardless of which decimals we use as
        // long as both tokens share decimals — which they do, both 6).
        wrappedAmount: Number(deficitBaseUnits) / 10 ** usdceDecimals,
        finalPusdBalance,
      };
    },

    async ensureUsdcApproved(requiredUsdc: number): Promise<{ ctfApproved: boolean; negRiskApproved: boolean }> {
      const collateralAddress = chainConfig.collateral.address;  // pUSD on v2
      const ctfAddress = chainConfig.contracts.ctf;
      const spenders = [
        { name: "ctfExchange", address: chainConfig.contracts.ctfExchange },
        { name: "negRiskCtfExchange", address: chainConfig.contracts.negRiskCtfExchange },
      ] as const;

      const minAllowance = BigInt(Math.ceil(requiredUsdc * 10 ** chainConfig.collateral.decimals));
      const proxyAddress = env.PROXY_WALLET_ADDRESS;

      if (proxyAddress !== undefined) {
        // PROXY MODE: approvals must be set up via the Polymarket web UI ("Enable Trading").
        // The bot has no private key for the Gnosis Safe and cannot submit txs on its behalf
        // — read-only check only; throw fast if setup is incomplete.
        const [ctfAllowance, negRiskAllowance, ctfApprovedForAll, negRiskApprovedForAll] = await Promise.all([
          publicClient.readContract({ address: collateralAddress, abi: erc20Abi, functionName: "allowance", args: [proxyAddress, spenders[0].address] }),
          publicClient.readContract({ address: collateralAddress, abi: erc20Abi, functionName: "allowance", args: [proxyAddress, spenders[1].address] }),
          publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [proxyAddress, spenders[0].address] }),
          publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [proxyAddress, spenders[1].address] }),
        ]);

        const missing: string[] = [];
        if (ctfAllowance < minAllowance) missing.push("CTF Exchange (pUSD spend)");
        if (negRiskAllowance < minAllowance) missing.push("Neg-Risk CTF Exchange (pUSD spend)");
        if (!ctfApprovedForAll) missing.push("CTF Exchange (outcome-token transfer)");
        if (!negRiskApprovedForAll) missing.push("Neg-Risk CTF Exchange (outcome-token transfer)");

        if (missing.length > 0) {
          throw new Error(
            `Proxy wallet ${proxyAddress} has not approved: ${missing.join(", ")}. ` +
            `Log in to Polymarket.com and complete the "Enable Trading" setup step first.`,
          );
        }

        return { ctfApproved: false, negRiskApproved: false };
      }

      // EOA MODE: check and auto-approve with maxUint256 / setApprovalForAll as needed.
      const [ctfAllowance, negRiskAllowance, ctfApprovedForAll, negRiskApprovedForAll] = await Promise.all([
        publicClient.readContract({ address: collateralAddress, abi: erc20Abi, functionName: "allowance", args: [account.address, spenders[0].address] }),
        publicClient.readContract({ address: collateralAddress, abi: erc20Abi, functionName: "allowance", args: [account.address, spenders[1].address] }),
        publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [account.address, spenders[0].address] }),
        publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [account.address, spenders[1].address] }),
      ]);

      let ctfApproved = false;
      let negRiskApproved = false;

      // pUSD ERC-20 allowances — auto-approve with maxUint256 if short.
      const allowances = [ctfAllowance, negRiskAllowance];
      for (let i = 0; i < spenders.length; i++) {
        const spender = spenders[i]!;
        const allowance = allowances[i]!;
        if (allowance >= minAllowance) continue;

        const txHash = await client.writeContract({
          address: collateralAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [spender.address, maxUint256],
        });
        await publicClient.waitForTransactionReceipt({ hash: txHash });

        if (i === 0) ctfApproved = true;
        else negRiskApproved = true;
      }

      // CTF ERC-1155 setApprovalForAll — required for SELL orders (dump)
      const ctfApprovals = [ctfApprovedForAll, negRiskApprovedForAll];
      for (let i = 0; i < spenders.length; i++) {
        const spender = spenders[i]!;
        if (ctfApprovals[i]) continue;

        const txHash = await client.writeContract({
          address: ctfAddress,
          abi: ctfAbi,
          functionName: "setApprovalForAll",
          args: [spender.address, true],
        });
        await publicClient.waitForTransactionReceipt({ hash: txHash });
        if (i === 0) ctfApproved = true;
        else negRiskApproved = true;
      }

      return { ctfApproved, negRiskApproved };
    },
  };
}
