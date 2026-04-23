/**
 * diagnose-fill.ts
 *
 * One-shot diagnostic for a fill notification that doesn't show in the UI.
 * Checks:
 *  1. Recent fill events in the DB (last 2h)
 *  2. market_runtime_state (what bot thinks is open)
 *  3. Polymarket data-api positions for the proxy wallet
 *  4. On-chain USDC balance via RPC
 *  5. Recent dump/position events for context
 */

import { config as loadEnv } from "dotenv";
loadEnv();

import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { desc, gte } from "drizzle-orm";
import * as schema from "../db/schema";

const DATABASE_URL  = process.env["DATABASE_URL"]!;
const RPC_URL       = process.env["RPC_URL"]!;
const PROXY_WALLET  = (process.env["PROXY_WALLET_ADDRESS"] ?? "").toLowerCase();

const USDC_ADDRESS  = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174"; // USDC.e on Polygon
const DATA_API_URL  = "https://data-api.polymarket.com";

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function rpcCall(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (json.error) throw new Error(`RPC error: ${json.error.message}`);
  return json.result;
}

// ERC-20 balanceOf(address) selector = 0x70a08231
async function getUsdcBalance(wallet: string): Promise<number> {
  const paddedAddr = wallet.slice(2).padStart(64, "0");
  const data = `0x70a08231${paddedAddr}`;
  const hex = (await rpcCall("eth_call", [
    { to: USDC_ADDRESS, data },
    "latest",
  ])) as string;
  return parseInt(hex, 16) / 1e6;
}

async function getDataApiPositions(wallet: string) {
  const url = `${DATA_API_URL}/positions?user=${wallet}&sizeThreshold=.1`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`data-api positions: ${res.status} ${res.statusText}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return res.json() as Promise<any[]>;
}

const LINE = "────────────────────────────────────────────────────────────";
function fmt(n: number, dec = 2) { return n.toFixed(dec); }
function hr(label: string) { console.log(`\n${LINE}\n  ${label}\n${LINE}`); }

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const sql = postgres(DATABASE_URL);
  const db  = drizzle(sql, { schema });

  const walletRow = await db.select().from(schema.walletCredentials).limit(1);
  const eoaAddress = (walletRow[0]?.address ?? "").toLowerCase();

  console.log(`\n🔍  Polymarket Fill Diagnostic`);
  console.log(`    EOA wallet  : ${eoaAddress || "(not found in DB)"}`);
  console.log(`    Proxy wallet: ${PROXY_WALLET || "(not set)"}`);
  const queryWallet = PROXY_WALLET || eoaAddress;

  // ── 1. Recent fill events (DB) ─────────────────────────────────
  hr("1. DB fill events (last 2 hours)");
  const since = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const fills = await db
    .select()
    .from(schema.fillEvents)
    .where(gte(schema.fillEvents.timestamp, since))
    .orderBy(desc(schema.fillEvents.timestamp));

  if (fills.length === 0) {
    console.log("  ⚠️  No fill events logged in the last 2 hours.");
  } else {
    for (const f of fills) {
      const usdc = Number(f.price) * Number(f.filledSize);
      console.log(
        `  ${f.timestamp.toISOString()}  ${f.side.padEnd(4)}  ${Number(f.filledSize).toFixed(0).padStart(6)} @ $${Number(f.price).toFixed(3)} = $${fmt(usdc)}  [order: ${f.orderId.slice(0, 12)}…]  market: ${f.marketId.slice(0, 10)}…`,
      );
    }
  }

  // ── 2. Recent position events ───────────────────────────────────
  hr("2. DB position events (last 2 hours)");
  const posOpened = await db
    .select()
    .from(schema.positionOpenedEvents)
    .where(gte(schema.positionOpenedEvents.timestamp, since))
    .orderBy(desc(schema.positionOpenedEvents.timestamp));

  if (posOpened.length === 0) {
    console.log("  ⚠️  No position:opened events logged in the last 2 hours.");
  } else {
    for (const p of posOpened) {
      const cost = Number(p.price) * Number(p.size);
      console.log(
        `  ${p.timestamp.toISOString()}  ${p.negRisk ? "negRisk" : "regular"}  size=${Number(p.size).toFixed(0)}  price=$${Number(p.price).toFixed(3)}  cost≈$${fmt(cost)}  token: ${p.tokenId.slice(0, 12)}…`,
      );
    }
  }

  // ── 3. Recent dump events ───────────────────────────────────────
  hr("3. DB dump events (last 2 hours)");
  const dumps = await db
    .select()
    .from(schema.positionDumpedEvents)
    .where(gte(schema.positionDumpedEvents.timestamp, since))
    .orderBy(desc(schema.positionDumpedEvents.timestamp));

  const lpDumps = await db
    .select()
    .from(schema.lpDumpCompletedEvents)
    .where(gte(schema.lpDumpCompletedEvents.timestamp, since))
    .orderBy(desc(schema.lpDumpCompletedEvents.timestamp));

  if (dumps.length === 0 && lpDumps.length === 0) {
    console.log("  ⚠️  No dump events in the last 2 hours.");
  } else {
    for (const d of dumps) {
      const order = d.orderId ? `  order: ${d.orderId.slice(0, 12)}…` : "";
      const txs =
        d.transactionHashes && d.transactionHashes.length > 0
          ? `  tx: ${d.transactionHashes.map((h) => h.slice(0, 10) + "…").join(",")}`
          : "";
      console.log(
        `  [position:dumped]  ${d.timestamp.toISOString()}  size=${Number(d.size).toFixed(0)} @ $${Number(d.dumpPrice).toFixed(3)}  token: ${d.tokenId.slice(0, 12)}…${order}${txs}`,
      );
    }
    for (const d of lpDumps) {
      const txs =
        d.transactionHashes && d.transactionHashes.length > 0
          ? `  tx: ${d.transactionHashes.map((h) => h.slice(0, 10) + "…").join(",")}`
          : "";
      console.log(
        `  [lp:dump:complete]  ${d.timestamp.toISOString()}  market: ${d.marketId.slice(0, 10)}…  size=${Number(d.size).toFixed(0)} @ $${Number(d.dumpPrice).toFixed(3)}  spreadCost=$${Number(d.spreadCost).toFixed(2)}${txs}`,
      );
    }
  }

  // ── 4. Market runtime state (what bot thinks is open) ──────────
  hr("4. Bot market runtime state (all markets)");
  const runtimeRows = await db.select().from(schema.marketRuntimeState);
  if (runtimeRows.length === 0) {
    console.log("  (no runtime state rows)");
  } else {
    for (const r of runtimeRows) {
      console.log(
        `  market: ${r.marketId.slice(0, 10)}…  mid=$${Number(r.midpoint).toFixed(3)}`,
      );
    }
  }

  // ── 5. On-chain USDC balance ────────────────────────────────────
  hr("5. On-chain USDC balance");
  try {
    if (eoaAddress) {
      const eoaUsdc = await getUsdcBalance(eoaAddress);
      console.log(`  EOA   (${eoaAddress.slice(0, 8)}…): $${fmt(eoaUsdc)}`);
    }
    if (PROXY_WALLET && PROXY_WALLET !== eoaAddress) {
      const proxyUsdc = await getUsdcBalance(PROXY_WALLET);
      console.log(`  Proxy (${PROXY_WALLET.slice(0, 8)}…): $${fmt(proxyUsdc)}`);
    }
  } catch (err) {
    console.log(`  ❌  RPC error: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── 6. Polymarket data-api positions ───────────────────────────
  hr("6. Polymarket data-api positions (on-chain)");
  try {
    const positions = await getDataApiPositions(queryWallet);
    if (positions.length === 0) {
      console.log("  ⚠️  No open positions found via data-api (wallet is flat).");
    } else {
      for (const p of positions) {
        const pnl = Number(p.cashPnl) >= 0 ? `+$${fmt(Number(p.cashPnl))}` : `-$${fmt(Math.abs(Number(p.cashPnl)))}`;
        console.log(
          `  ${p.outcome.padEnd(3)} ${Number(p.size).toFixed(0).padStart(6)} @ avg $${Number(p.avgPrice).toFixed(3)}  cur $${Number(p.curPrice).toFixed(3)}  pnl=${pnl}  ${p.redeemable ? "✅ REDEEMABLE" : ""}${p.mergeable ? " 🔀 MERGEABLE" : ""}`,
        );
        console.log(`    ${p.eventTitle} — ${p.title}`);
        console.log(`    asset: ${p.asset}`);
      }
    }
  } catch (err) {
    console.log(`  ❌  data-api error: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── 7. Recent order:placed events to cross-reference ───────────
  hr("7. DB order:placed events (last 2 hours)");
  const ordersPlaced = await db
    .select()
    .from(schema.orderPlacedEvents)
    .where(gte(schema.orderPlacedEvents.timestamp, since))
    .orderBy(desc(schema.orderPlacedEvents.timestamp))
    .limit(20);

  if (ordersPlaced.length === 0) {
    console.log("  (no orders placed in the last 2 hours)");
  } else {
    for (const o of ordersPlaced) {
      const cost = Number(o.price) * Number(o.size);
      console.log(
        `  ${o.timestamp.toISOString()}  ${o.side.padEnd(4)}  ${Number(o.size).toFixed(0).padStart(6)} @ $${Number(o.price).toFixed(3)} ≈ $${fmt(cost)}  [${o.orderId.slice(0, 12)}…]  layer=${o.layer}`,
      );
    }
  }

  await sql.end();

  console.log("\n✅  Diagnostic complete.\n");
}

main().catch((err) => {
  console.error("Diagnostic failed:", err);
  process.exit(1);
});
