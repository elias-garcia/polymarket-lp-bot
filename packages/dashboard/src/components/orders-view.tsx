"use client";

import { useState } from "react";
import useSWR from "swr";
import { ChevronLeft, ChevronRight } from "lucide-react";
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
  | "market_disabled"
  | "drift"
  | "depth_change"
  | "fill_tripped"
  | "exchange"
  | "shutdown"
  | "periodic"
  | "unwind_repost"
  | "boot_reconcile"
  | "orphan_sweep";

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
  items: AnyOrder[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  availableReasons: Array<{ reason: string; count: number }>;
  reasonFilter: string;
  stats: {
    placedCount: number;
    cancelledCount: number;
    filledCount: number;
    dumpedCount: number;
  };
  /** True when at least one event-type's count today exceeded `perTypeCap`. */
  truncated: boolean;
  /** The per-type cap used to fetch the table window (badges are uncapped). */
  perTypeCap: number;
};

const CANCEL_REASON_STYLES: Record<CancelReason, { label: string; className: string }> = {
  stale:           { label: "Stale",            className: "bg-secondary text-muted-foreground" },
  drift:           { label: "Drift",            className: "bg-amber-500/15 text-amber-500" },
  depth_change:    { label: "Depth Change",     className: "bg-cyan-500/15 text-cyan-500" },
  fill_tripped:    { label: "Fill Tripped",     className: "bg-rose-500/15 text-rose-500" },
  market_disabled: { label: "Market Disabled",  className: "bg-orange-500/15 text-orange-500" },
  exchange:        { label: "Exchange",         className: "bg-blue-500/15 text-blue-400" },
  shutdown:        { label: "Shutdown",         className: "bg-violet-500/15 text-violet-400" },
  periodic:        { label: "Periodic",         className: "bg-indigo-500/15 text-indigo-400" },
  // Unwind engine cancels its passive ASK to repost or escalate to FAK.
  unwind_repost:   { label: "Unwind Repost",    className: "bg-purple-500/15 text-purple-400" },
  // Boot reconciler cleaned up a stale order from a previous session.
  boot_reconcile:  { label: "Boot Reconcile",   className: "bg-teal-500/15 text-teal-400" },
  // Periodic orphan reconciler cancelled an order live on Polymarket
  // but missing from the bot's tracked-orderId state.
  orphan_sweep:    { label: "Orphan Sweep",     className: "bg-pink-500/15 text-pink-400" },
};

function reasonLabel(reason: string): string {
  const style = CANCEL_REASON_STYLES[reason as CancelReason];
  return style?.label ?? reason;
}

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

const PAGE_SIZE_OPTIONS = [25, 50, 100, 200] as const;

export function OrdersView(): React.JSX.Element {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(50);
  const [reason, setReason] = useState<string>("all");

  const qs = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
    reason,
  });
  const { data, isLoading } = useSWR<OrdersData>(`/api/orders?${qs.toString()}`, fetcher, {
    refreshInterval: 10_000,
    keepPreviousData: true,
  });

  const items = data?.items ?? [];
  const stats = data?.stats;
  const totalCount = data?.totalCount ?? 0;
  const totalPages = data?.totalPages ?? 1;
  const currentPage = data?.page ?? page;
  const availableReasons = data?.availableReasons ?? [];

  const firstRow = totalCount === 0 ? 0 : (currentPage - 1) * pageSize + 1;
  const lastRow = Math.min(currentPage * pageSize, totalCount);

  const resetToPage1 = () => setPage(1);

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

      {/* Filter + page-size controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm text-muted-foreground" htmlFor="reason-filter">
            Reason
          </label>
          <select
            id="reason-filter"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              resetToPage1();
            }}
            className={cn(
              "h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground",
              "focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-1",
            )}
          >
            <option value="all">All events</option>
            {availableReasons.map((r) => (
              <option key={r.reason} value={r.reason}>
                {reasonLabel(r.reason)} ({r.count})
              </option>
            ))}
          </select>
          {reason !== "all" && (
            <button
              type="button"
              onClick={() => { setReason("all"); resetToPage1(); }}
              className="text-xs text-muted-foreground underline hover:text-foreground"
            >
              clear
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <label className="text-sm text-muted-foreground" htmlFor="page-size">
            Rows per page
          </label>
          <select
            id="page-size"
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              resetToPage1();
            }}
            className={cn(
              "h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground",
              "focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-1",
            )}
          >
            {PAGE_SIZE_OPTIONS.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </div>
      </div>

      <Card className="overflow-hidden">
        {isLoading && !data ? (
          <p className="p-5 text-base text-muted-foreground">Loading…</p>
        ) : (
          <div className="overflow-x-auto md:overflow-auto md:max-h-[calc(100vh-14rem)]">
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
                {items.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 text-center text-sm text-muted-foreground">
                      No orders match the current filter.
                    </td>
                  </tr>
                )}
                {items.map((order) => {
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

      {/* Pagination footer */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground tabular-nums">
          {totalCount === 0
            ? "0 events"
            : `${firstRow.toLocaleString()}–${lastRow.toLocaleString()} of ${totalCount.toLocaleString()} events shown`}
          {data?.truncated === true && (
            <span className="ml-2 text-amber-500">
              · table capped at {data.perTypeCap.toLocaleString()} per event type — older rows excluded; badges above show today's true totals
            </span>
          )}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-md border border-input px-2.5 text-sm",
              "hover:bg-secondary transition-colors",
              "disabled:opacity-40 disabled:cursor-not-allowed",
            )}
            aria-label="Previous page"
          >
            <ChevronLeft className="h-4 w-4" />
            Prev
          </button>
          <span className="text-sm tabular-nums text-muted-foreground">
            Page {currentPage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-md border border-input px-2.5 text-sm",
              "hover:bg-secondary transition-colors",
              "disabled:opacity-40 disabled:cursor-not-allowed",
            )}
            aria-label="Next page"
          >
            Next
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
