"use client";

import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type PlacedOrder = {
  id: number;
  orderId: string;
  marketId: string;
  title: string | null;
  tokenId: string;
  side: string;
  price: string;
  size: string;
  layer: number;
  timestamp: string;
  type: "placed";
};

type CancelledOrder = {
  id: number;
  orderId: string;
  marketId: string;
  title: string | null;
  reason: string;
  timestamp: string;
  type: "cancelled";
};

type AnyOrder = PlacedOrder | CancelledOrder;

type OrdersData = {
  placed: PlacedOrder[];
  cancelled: CancelledOrder[];
  all: AnyOrder[];
  stats: {
    placedCount: number;
    cancelledCount: number;
  };
};

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

export function OrdersView(): React.JSX.Element {
  const { data, isLoading } = useSWR<OrdersData>("/api/orders?limit=100", fetcher, {
    refreshInterval: 10_000,
  });

  const all = data?.all ?? [];
  const stats = data?.stats;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Orders</h1>
          <p className="text-base text-muted-foreground">Last 24h order activity</p>
        </div>
        {stats !== undefined && (
          <div className="flex gap-2">
            <Badge variant="success">{stats.placedCount.toString()} placed</Badge>
            <Badge variant="secondary">{stats.cancelledCount.toString()} cancelled</Badge>
          </div>
        )}
      </div>

      <Card>
        {isLoading ? (
          <p className="p-5 text-base text-muted-foreground">Loading…</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Market</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Side</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead className="text-right">Size / Reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {all.map((order) => {
                  if (order.type === "placed") {
                    const isBuy = order.side === "BUY";
                    return (
                      <TableRow key={`placed-${order.id.toString()}`}>
                        <TableCell className="text-sm text-muted-foreground">
                          {new Date(order.timestamp).toLocaleTimeString()}
                        </TableCell>
                        <TableCell
                          className="max-w-[140px] truncate text-sm"
                          title={order.title ?? order.marketId}
                        >
                          {order.title?.slice(0, 30) ?? order.marketId.slice(0, 14) + "…"}
                        </TableCell>
                        <TableCell>
                          <Badge variant="default">Placed</Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={isBuy ? "success" : "danger"}>{order.side}</Badge>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-sm font-mono">
                          {(Number(order.price) * 100).toFixed(1)}¢
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-sm">
                          {Number(order.size).toFixed(1)} L{order.layer.toString()}
                        </TableCell>
                      </TableRow>
                    );
                  } else {
                    return (
                      <TableRow key={`cancelled-${order.id.toString()}`} className="opacity-60">
                        <TableCell className="text-sm text-muted-foreground">
                          {new Date(order.timestamp).toLocaleTimeString()}
                        </TableCell>
                        <TableCell
                          className="max-w-[140px] truncate text-sm"
                          title={order.title ?? order.marketId}
                        >
                          {order.title?.slice(0, 30) ?? order.marketId.slice(0, 14) + "…"}
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary">Cancelled</Badge>
                        </TableCell>
                        <TableCell>—</TableCell>
                        <TableCell className="text-right text-sm text-muted-foreground">—</TableCell>
                        <TableCell className="text-right text-sm text-muted-foreground truncate max-w-[100px]" title={order.reason}>
                          {order.reason.slice(0, 20)}{order.reason.length > 20 ? "…" : ""}
                        </TableCell>
                      </TableRow>
                    );
                  }
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}
