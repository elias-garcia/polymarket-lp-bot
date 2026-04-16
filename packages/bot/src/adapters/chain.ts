import {
  createWalletClient,
  createPublicClient,
  http,
  erc20Abi,
  maxUint256,
  zeroAddress,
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

  /** Get the on-chain USDC.e balance for this wallet. */
  getUsdcBalance(): Promise<number>;

  /**
   * Get the native MATIC balance for the trading wallet, in MATIC units.
   * Used at startup to verify there is enough gas for on-chain operations.
   */
  getNativeBalance(): Promise<number>;

  /**
   * Ensure the CTF Exchange contracts have sufficient USDC spending approval.
   * Called once at startup in live mode. If allowance < `requiredUsdc` for
   * either exchange, submits an `approve(spender, maxUint256)` transaction so
   * the allowance never needs to be topped up again.
   *
   * `requiredUsdc` should be set to `config.orderSizing.totalCapital` so that
   * a stale partial approval (e.g. a previous exact-amount approve) is caught.
   *
   * Returns a summary of which approvals were sent.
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

const ORDER_TYPES = {
  Order: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "taker", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "makerAmount", type: "uint256" },
    { name: "takerAmount", type: "uint256" },
    { name: "expiration", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "feeRateBps", type: "uint256" },
    { name: "side", type: "uint8" },
    { name: "signatureType", type: "uint8" },
  ],
} as const;

// ─── Order Signing Types ────────────────────────────────────────

export type SignOrderParams = Readonly<{
  tokenId: TokenId;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  negRisk: boolean;
  feeRateBps?: number;
}>;

export type SignedOrder = Readonly<{
  salt: number;
  maker: string;
  signer: string;
  taker: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  expiration: string;
  nonce: string;
  feeRateBps: string;
  side: "BUY" | "SELL";
  signatureType: number;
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

      const domain = {
        name: "Polymarket CTF Exchange",
        version: "1",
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
      // feeRateBps is embedded in the EIP-712 signed struct and validated by
      // the CLOB for equality against the market's configured base_fee —
      // wrong value → rejected order with "invalid fee rate".
      //
      // Polymarket has a single fee rate per market (not separate maker/taker);
      // the same value is used for every order on that market regardless of
      // side or order type. LP reward markets today all have base_fee = 0.
      // Makers are never charged (they receive rebates), but the signed
      // value must still match the configured rate.
      //
      // Callers must pass LpMarketConfig.makerFeeRate (fetched from CLOB
      // `maker_base_fee`, which is misnamed upstream — it is the single
      // per-market base fee rate, not a maker-specific value).
      const feeRateBps = BigInt(params.feeRateBps ?? 0);

      // Signature types (Polymarket CLOB spec):
      //   0 = EOA              — maker = signer = EOA, no proxy
      //   1 = POLY_PROXY       — Magic / email wallets (custom non-Gnosis-Safe proxy)
      //   2 = POLY_GNOSIS_SAFE — MetaMask / Rainbow / Coinbase (1-of-1 Gnosis Safe proxy)
      //
      // When PROXY_WALLET_ADDRESS is set, maker = proxy and signer = EOA.
      const proxyAddress = env.PROXY_WALLET_ADDRESS;
      const maker = proxyAddress ?? account.address;
      const signatureType = walletSignatureType;

      const message = {
        salt: BigInt(salt),
        maker,
        signer: account.address,
        taker: zeroAddress,
        tokenId: BigInt(params.tokenId),
        makerAmount,
        takerAmount,
        expiration: 0n, // GTC — no expiry
        nonce: 0n,
        feeRateBps,
        side: sideNum,       // EIP-712: uint8 (0=BUY, 1=SELL)
        signatureType,
      };

      const signature = await client.signTypedData({
        domain,
        types: ORDER_TYPES,
        primaryType: "Order",
        message,
      });

      return {
        salt,
        maker,
        signer: account.address,
        taker: zeroAddress,
        tokenId: params.tokenId,
        makerAmount: makerAmount.toString(),
        takerAmount: takerAmount.toString(),
        expiration: "0",
        nonce: "0",
        feeRateBps: feeRateBps.toString(),
        side: params.side,   // JSON: "BUY" | "SELL" (Side is a string enum in the API)
        signatureType,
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

    async ensureUsdcApproved(requiredUsdc: number): Promise<{ ctfApproved: boolean; negRiskApproved: boolean }> {
      const usdcAddress = chainConfig.collateral.address;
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
          publicClient.readContract({ address: usdcAddress, abi: erc20Abi, functionName: "allowance", args: [proxyAddress, spenders[0].address] }),
          publicClient.readContract({ address: usdcAddress, abi: erc20Abi, functionName: "allowance", args: [proxyAddress, spenders[1].address] }),
          publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [proxyAddress, spenders[0].address] }),
          publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [proxyAddress, spenders[1].address] }),
        ]);

        const missing: string[] = [];
        if ((ctfAllowance ?? 0n) < minAllowance) missing.push("CTF Exchange (USDC)");
        if ((negRiskAllowance ?? 0n) < minAllowance) missing.push("Neg-Risk CTF Exchange (USDC)");
        if (!ctfApprovedForAll) missing.push("CTF Exchange (YES tokens)");
        if (!negRiskApprovedForAll) missing.push("Neg-Risk CTF Exchange (YES tokens)");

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
        publicClient.readContract({ address: usdcAddress, abi: erc20Abi, functionName: "allowance", args: [account.address, spenders[0].address] }),
        publicClient.readContract({ address: usdcAddress, abi: erc20Abi, functionName: "allowance", args: [account.address, spenders[1].address] }),
        publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [account.address, spenders[0].address] }),
        publicClient.readContract({ address: ctfAddress, abi: ctfAbi, functionName: "isApprovedForAll", args: [account.address, spenders[1].address] }),
      ]);

      let ctfApproved = false;
      let negRiskApproved = false;

      // USDC ERC-20 allowances
      for (let i = 0; i < spenders.length; i++) {
        const spender = spenders[i]!;
        const allowance = i === 0 ? ctfAllowance : negRiskAllowance;
        if (allowance === undefined || allowance >= minAllowance) continue;

        const txHash = await client.writeContract({
          address: usdcAddress,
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
