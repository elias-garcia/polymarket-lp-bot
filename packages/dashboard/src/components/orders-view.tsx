"use client";

import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { cn, fmtTokenSize, fmtUsdc, fmtCents } from "@/lib/utils";

type PlacedOrder = {
  id: number;
  orderId: string;
  marketId: string;
  title: string | null;
  tokenId: string;
  side: string;
  price: string;
  size: string;
  timestamp: string;
  type: "placed";
};

type CancelReason =
  | "stale"
  | "circuit_breaker"
  | "market_disabled"
  | "drift"
  | "depth_change"
  | "fill_tripped"
  | "exchange"
  | "shutdown";

type CancelledOrder = {
  id: number;
  orderId: string;
  marketId: string;
  title: string | null;
  reason: string;
  timestamp: string;
  type: "cancelled";
};

type FilledOrder = {
  id: number;
  orderId: string;
  marketId: string;
  title: string | null;
  tokenId: string;
  side: string;
  price: string;
  size: string;
  timestamp: string;
  type: "filled";
};

type DumpedOrder = {
  id: number;
  marketId: string;
  title: string | null;
  tokenId: string;
  dumpPrice: string;
  size: string;
  spreadCost: string;
  timestamp: string;
  type: "dumped";
};

type AnyOrder = PlacedOrder | CancelledOrder | FilledOrder | DumpedOrder;

type OrdersData = {
  placed: PlacedOrder[];
  cancelled: CancelledOrder[];
  filled: FilledOrder[];
  dumped: DumpedOrder[];
  all: AnyOrder[];
  stats: {
    placedCount: number;
    cancelledCount: number;
    filledCount: number;
    dumpedCount: number;
  };
};

const CANCEL_REASON_STYLES: Record<CancelReason, { label: string; className: string }> = {
  stale:           { label: "Stale",           className: "bg-secondary text-muted-foreground" },
  drift:           { label: "Drift",            className: "bg-amber-500/15 text-amber-500" },
  depth_change:    { label: "Depth Change",     className: "bg-cyan-500/15 text-cyan-500" },
  circuit_breaker: { label: "Circuit Breaker",  className: "bg-rose-500/15 text-rose-500" },
  fill_tripped:    { label: "Fill Tripped",     className: "bg-rose-500/15 text-rose-500" },
  market_disabled: { label: "Market Disabled",  className: "bg-orange-500/15 text-orange-500" },
  exchange:        { label: "Exchange",         className: "bg-blue-500/15 text-blue-400" },
  shutdown:        { label: "Shutdown",         className: "bg-violet-500/15 text-violet-400" },
};

function CancelReasonBadge({ reason }: { reason: string }): React.JSX.Element {
  const style = CANCEL_REASON_STYLES[reason as CancelReason];
  if (style) {
    return (
      <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", style.className)}>
        {style.label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-secondary text-muted-foreground" title={reason}>
      {reason.slice(0, 20)}{reason.length > 20 ? "…" : ""}
    </span>
  );
}

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

export function OrdersView(): React.JSX.Element {
  const { data, isLoading } = useSWR<OrdersData>("/api/orders?limit=200", fetcher, {
    refreshInterval: 10_000,
  });

  const all = data?.all ?? [];
  const stats = data?.stats;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold">Orders</h1>
          <p className="text-base text-muted-foreground">Today's order activity</p>
        </div>
        {stats !== undefined && (
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="success">{stats.placedCount.toString()} placed</Badge>
            <Badge variant="secondary">{stats.cancelledCount.toString()} cancelled</Badge>
            <Badge variant="default" className="bg-emerald-500/15 text-emerald-500">
              {stats.filledCount.toString()} filled
            </Badge>
            <Badge variant="default" className="bg-rose-500/15 text-rose-500">
              {stats.dumpedCount.toString()} dumped
            </Badge>
          </div>
        )}
      </div>

      <Card className="overflow-hidden">
        {isLoading ? (
          <p className="p-5 text-base text-muted-foreground">Loading…</p>
        ) : (
          <div className="overflow-x-auto md:overflow-auto md:max-h-[calc(100vh-10rem)]">
            <table className="w-full text-base">
              <thead className="sticky top-0 z-10">
                <tr className="border-b bg-muted/30 backdrop-blur-sm">
                  <th className="px-4 py-2 text-left text-sm font-medium text-muted-foreground">Time</th>
                  <th className="px-4 py-2 text-left text-sm font-medium text-muted-foreground">Market</th>
                  <th className="px-4 py-2 text-left text-sm font-medium text-muted-foreground">Type</th>
                  <th className="px-4 py-2 text-left text-sm font-medium text-muted-foreground">Side</th>
                  <th className="px-4 py-2 text-right text-sm font-medium text-muted-foreground">Price</th>
                  <th className="hidden sm:table-cell px-4 py-2 text-right text-sm font-medium text-muted-foreground">Size (tokens)</th>
                  <th className="px-4 py-2 text-right text-sm font-medium text-muted-foreground">Size ($)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {all.map((order) => {
                  const timeCell = (
                    <td className="px-4 py-2 text-sm text-muted-foreground whitespace-nowrap">
                      {new Date(order.timestamp).toLocaleTimeString()}
                    </td>
                  );
                  const marketCell = (
                    <td
                      className="px-4 py-2 max-w-[180px] truncate text-sm"
                      title={order.title ?? order.marketId}
                    >
                      {order.title?.slice(0, 35) ?? order.marketId.slice(0, 14) + "…"}
                    </td>
                  );

                  if (order.type === "placed") {
                    const isBuy = order.side === "BUY";
                    const size = Number(order.size);
                    const price = Number(order.price);
                    return (
                      <tr key={`placed-${order.id.toString()}`} className="hover:bg-muted/30 transition-colors">
                        {timeCell}
                        {marketCell}
                        <td className="px-4 py-2">
                          <Badge variant="default">Placed</Badge>
                        </td>
                        <td className="px-4 py-2">
                          <Badge variant={isBuy ? "success" : "danger"}>{order.side}</Badge>
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums text-sm font-mono">
                          {fmtCents(price)}
                        </td>
                        <td className="hidden sm:table-cell px-4 py-2 text-right tabular-nums text-sm font-mono">
                          {fmtTokenSize(size)}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums text-sm font-mono text-muted-foreground">
                          {fmtUsdc(size * price)}
                        </td>
                      </tr>
                    );
                  }

                  if (order.type === "cancelled") {
                    return (
                      <tr key={`cancelled-${order.id.toString()}`} className="opacity-50 hover:opacity-75 hover:bg-muted/30 transition-colors">
                        {timeCell}
                        {marketCell}
                        <td className="px-4 py-2">
                          <Badge variant="secondary">Cancelled</Badge>
                        </td>
                        <td className="px-4 py-2 text-sm text-muted-foreground">—</td>
                        <td className="px-4 py-2 text-right text-sm text-muted-foreground">—</td>
                        <td className="px-4 py-2 text-right" colSpan={2}>
                          <CancelReasonBadge reason={order.reason} />
                        </td>
                      </tr>
                    );
                  }

                  if (order.type === "filled") {
                    const isBuy = order.side === "BUY";
                    const size = Number(order.size);
                    const price = Number(order.price);
                    return (
                      <tr
                        key={`filled-${order.id.toString()}`}
                        className="bg-emerald-500/5 hover:bg-emerald-500/10 transition-colors"
                      >
                        {timeCell}
                        {marketCell}
                        <td className="px-4 py-2">
                          <Badge variant="default" className="bg-emerald-500/15 text-emerald-500">
                            Filled
                          </Badge>
                        </td>
                        <td className="px-4 py-2">
                          <Badge variant={isBuy ? "success" : "danger"}>{order.side}</Badge>
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums text-sm font-mono">
                          {fmtCents(price)}
                        </td>
                        <td className="hidden sm:table-cell px-4 py-2 text-right tabular-nums text-sm font-mono">
                          {fmtTokenSize(size)}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums text-sm font-mono text-muted-foreground">
                          {fmtUsdc(size * price)}
                        </td>
                      </tr>
                    );
                  }

                  // dumped
                  const size = Number(order.size);
                  const dumpPrice = Number(order.dumpPrice);
                  return (
                    <tr
                      key={`dumped-${order.id.toString()}`}
                      className="bg-rose-500/5 hover:bg-rose-500/10 transition-colors"
                    >
                      {timeCell}
                      {marketCell}
                      <td className="px-4 py-2">
                        <Badge variant="default" className="bg-rose-500/15 text-rose-500">
                          Dumped
                        </Badge>
                      </td>
                      <td className="px-4 py-2">
                        <Badge variant="danger">SELL</Badge>
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums text-sm font-mono">
                        {fmtCents(dumpPrice)}
                      </td>
                      <td className="hidden sm:table-cell px-4 py-2 text-right tabular-nums text-sm font-mono">
                        {fmtTokenSize(size)}
                      </td>
                      <td
                        className="px-4 py-2 text-right tabular-nums text-sm font-mono text-muted-foreground"
                        title={`Spread cost: ${fmtUsdc(Number(order.spreadCost))}`}
                      >
                        {fmtUsdc(size * dumpPrice)}
                        <span className="ml-1.5 text-xs opacity-60">
                          −{fmtUsdc(Number(order.spreadCost))}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
