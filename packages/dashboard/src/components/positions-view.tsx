"use client";

import useSWR from "swr";
import { Card } from "@/components/ui/card";
import { cn, fmtCents, fmtRelTime, fmtTokenSize, fmtUsdc } from "@/lib/utils";

type OpenPosition = {
  tokenId: string;
  marketId: string;
  title: string | null;
  size: number;
  totalOpened: number;
  totalDumped: number;
  avgFillPrice: number;
  negRisk: boolean;
  firstFilledAt: string;
  lastFilledAt: string;
};

type OpenedEvent = {
  id: number;
  marketId: string;
  title: string | null;
  tokenId: string;
  size: number;
  price: number;
  negRisk: boolean;
  timestamp: string;
};

type DumpedEvent = {
  id: number;
  tokenId: string;
  size: number;
  dumpPrice: number;
  timestamp: string;
};

type PositionsData = {
  open: OpenPosition[];
  recentOpened: OpenedEvent[];
  recentDumped: DumpedEvent[];
  stats: {
    openCount: number;
    totalOutstandingSize: number;
    totalOutstandingNotional: number;
  };
};

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

function shortToken(tokenId: string): string {
  return `${tokenId.slice(0, 6)}…${tokenId.slice(-4)}`;
}

export function PositionsView(): React.JSX.Element {
  const { data, error, isLoading } = useSWR<PositionsData>(
    "/api/positions?limit=100",
    fetcher,
    { refreshInterval: 5_000 },
  );

  if (isLoading) {
    return <div className="text-muted-foreground">Loading positions…</div>;
  }
  if (error || !data) {
    return (
      <div className="text-rose-500">Failed to load positions.</div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Page header */}
      <div>
        <h1 className="text-xl font-semibold">Positions</h1>
        <p className="text-base text-muted-foreground">Open YES-token inventory</p>
      </div>
      {/* ── Stats row ───────────────────────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard label="Open positions" value={data.stats.openCount.toString()} />
        <StatCard
          label="Outstanding size"
          value={fmtTokenSize(data.stats.totalOutstandingSize)}
          suffix="tokens"
        />
        <StatCard
          label="Outstanding notional"
          value={fmtUsdc(data.stats.totalOutstandingNotional)}
          subtitle="at avg fill price"
        />
      </div>

      {/* ── Open positions table ─────────────────────────────────── */}
      <Card className="p-4">
        <h2 className="mb-3 text-lg font-semibold">
          Open positions{" "}
          <span className="text-muted-foreground text-sm font-normal">
            ({data.open.length})
          </span>
        </h2>
        {data.open.length === 0 ? (
          <p className="text-muted-foreground">No open positions.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="py-2 text-left font-medium">Market</th>
                  <th className="py-2 text-right font-medium">Size</th>
                  <th className="hidden sm:table-cell py-2 text-right font-medium">Avg fill</th>
                  <th className="py-2 text-right font-medium">Notional</th>
                  <th className="hidden md:table-cell py-2 text-right font-medium">Opened / Dumped</th>
                  <th className="hidden sm:table-cell py-2 text-right font-medium">Age</th>
                </tr>
              </thead>
              <tbody>
                {data.open.map((p) => (
                  <tr key={p.tokenId} className="border-b border-border/50">
                    <td className="py-2">
                      <div className="flex flex-col">
                        <span className="font-medium">
                          {p.title ?? shortToken(p.marketId)}
                        </span>
                        <span
                          className="text-xs text-muted-foreground"
                          title={p.tokenId}
                        >
                          YES · {shortToken(p.tokenId)}
                          {p.negRisk && (
                            <span className="ml-1 rounded bg-purple-500/15 px-1 py-0.5 text-[10px] text-purple-400">
                              negRisk
                            </span>
                          )}
                        </span>
                      </div>
                    </td>
                    <td className="py-2 text-right font-mono">
                      {fmtTokenSize(p.size)}
                    </td>
                    <td className="hidden sm:table-cell py-2 text-right font-mono">
                      {fmtCents(p.avgFillPrice)}
                    </td>
                    <td className="py-2 text-right font-mono">
                      {fmtUsdc(p.size * p.avgFillPrice)}
                    </td>
                    <td className="hidden md:table-cell py-2 text-right font-mono text-xs text-muted-foreground">
                      {fmtTokenSize(p.totalOpened)} / {fmtTokenSize(p.totalDumped)}
                    </td>
                    <td className="hidden sm:table-cell py-2 text-right text-xs text-muted-foreground">
                      {fmtRelTime(p.firstFilledAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* ── Event log: two columns ────────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <EventCard
          title="Recent fills (opened)"
          rows={data.recentOpened.slice(0, 25)}
          renderRow={(e) => (
            <div key={e.id} className="flex items-center justify-between gap-2 border-b border-border/50 py-2 text-sm">
              <div className="min-w-0 flex-1 truncate">
                <div className="truncate font-medium">
                  {e.title ?? shortToken(e.marketId)}
                </div>
                <div className="text-xs text-muted-foreground">
                  {shortToken(e.tokenId)}
                </div>
              </div>
              <div className="shrink-0 text-right font-mono">
                <div>
                  {fmtTokenSize(e.size)} @ {fmtCents(e.price)}
                </div>
                <div className="text-xs text-muted-foreground">
                  {fmtRelTime(e.timestamp)}
                </div>
              </div>
            </div>
          )}
        />
        <EventCard
          title="Recent dumps"
          rows={data.recentDumped.slice(0, 25)}
          renderRow={(e) => (
            <div key={e.id} className="flex items-center justify-between gap-2 border-b border-border/50 py-2 text-sm">
              <div className="min-w-0 flex-1 truncate">
                <div className="truncate font-mono text-xs text-muted-foreground">
                  {shortToken(e.tokenId)}
                </div>
              </div>
              <div className="shrink-0 text-right font-mono">
                <div>
                  {fmtTokenSize(e.size)} @ {fmtCents(e.dumpPrice)}
                </div>
                <div className="text-xs text-muted-foreground">
                  {fmtRelTime(e.timestamp)}
                </div>
              </div>
            </div>
          )}
        />
      </div>
    </div>
  );
}

function StatCard({
  label,
  value,
  subtitle,
  suffix,
}: {
  label: string;
  value: string;
  subtitle?: string;
  suffix?: string;
}): React.JSX.Element {
  return (
    <Card className="p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-baseline gap-1">
        <span className="text-2xl font-semibold font-mono">{value}</span>
        {suffix !== undefined && (
          <span className="text-sm text-muted-foreground">{suffix}</span>
        )}
      </div>
      {subtitle !== undefined && (
        <div className="mt-1 text-xs text-muted-foreground">{subtitle}</div>
      )}
    </Card>
  );
}

function EventCard<T>({
  title,
  rows,
  renderRow,
}: {
  title: string;
  rows: readonly T[];
  renderRow: (row: T) => React.ReactNode;
}): React.JSX.Element {
  return (
    <Card className={cn("p-4")}>
      <h3 className="mb-2 text-base font-semibold">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No events yet.</p>
      ) : (
        <div className="flex flex-col">{rows.map(renderRow)}</div>
      )}
    </Card>
  );
}
