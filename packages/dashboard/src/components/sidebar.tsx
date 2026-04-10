"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  BarChart3,
  DollarSign,
  LayoutDashboard,
  TrendingUp,
  Zap,
} from "lucide-react";
import { cn } from "@/lib/utils";
import useSWR from "swr";

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

const nav = [
  { href: "/", label: "Cockpit", icon: LayoutDashboard },
  { href: "/rewards", label: "Rewards", icon: Zap },
  { href: "/markets", label: "Markets", icon: Activity },
  { href: "/pnl", label: "P&L", icon: DollarSign },
  { href: "/orders", label: "Orders", icon: TrendingUp },
  { href: "/analytics", label: "Analytics", icon: BarChart3 },
] as const;

export function Sidebar(): React.JSX.Element {
  const pathname = usePathname();
  const { data } = useSWR<{ tradingMode: "paper" | "live" }>("/api/cockpit", fetcher, { refreshInterval: 10_000 });
  const isLive = data?.tradingMode === "live";

  return (
    <>
      {/* ── Desktop: left sidebar ─────────────────────────────── */}
      <aside className="hidden md:flex w-52 flex-col border-r border-border bg-card px-2 py-4 shrink-0">
        {/* Logo */}
        <div className="mb-6 px-3 py-1">
          <span className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <span className="flex h-6 w-6 items-center justify-center rounded bg-primary text-[11px] font-bold text-primary-foreground">
              LP
            </span>
            Polymarket LP
          </span>
        </div>

        {/* Nav */}
        <nav className="flex flex-1 flex-col gap-0.5">
          {nav.map(({ href, label, icon: Icon }) => {
            const active = pathname === href;
            return (
              <Link
                key={href}
                href={href}
                className={cn(
                  "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {label}
              </Link>
            );
          })}
        </nav>

        <div className="px-3 pb-1 pt-4">
          {isLive ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-green-50 px-2 py-1 text-[11px] font-medium text-green-700 ring-1 ring-inset ring-green-600/20 dark:bg-green-950 dark:text-green-400 dark:ring-green-500/30">
              <span className="h-1.5 w-1.5 rounded-full bg-green-500 dark:bg-green-400" />
              Live mode
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-700 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-950 dark:text-amber-400 dark:ring-amber-500/30">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
              Paper mode
            </span>
          )}
        </div>
      </aside>

      {/* ── Mobile: bottom nav bar ────────────────────────────── */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-50 flex border-t border-border bg-card">
        {nav.map(({ href, label, icon: Icon }) => {
          const active = pathname === href;
          return (
            <Link
              key={href}
              href={href}
              className={cn(
                "flex flex-1 flex-col items-center justify-center gap-1 py-2 text-[11px] font-medium transition-colors",
                active ? "text-primary" : "text-muted-foreground",
              )}
            >
              <Icon className="h-5 w-5" />
              {label}
            </Link>
          );
        })}
      </nav>
    </>
  );
}
