"use client";

import { useState, useEffect, useRef, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import {
  AlertTriangle,
  CheckCircle2,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Save,
  XCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

// ─── Types ────────────────────────────────────────────────────────────────────

type BotStatus = "running" | "paused" | "restarting" | "crashed" | "stopped";

type ConfigRow = {
  depthShieldMultiplier: string;
  depthShieldMinUsdc: string;
  depthShieldTolerancePct: string | null;
  stopLossThreshold: string;
  totalCapital: string;
  bypassMinOrderSizeCheck: boolean;
  orderSizingTolerancePct: string | null;
  pollIntervalMs: number | null;
  fastScanIntervalMs: number | null;
  minRatePerDay: string;
  maxActiveMarkets: number | null;
  // allowedTagSlugs is hardcoded in the bot's config.ts — not a runtime knob.
  // scannerMode flips between using that hardcoded slug filter ("sports") and
  // querying every reward market with no filter ("all"). Stored as plain
  // string and round-tripped to the bot_config row's `scanner_mode` column.
  scannerMode: "sports" | "all" | null;
  skipMarketsStartingWithinHours: string | null;
  absentScanTolerance: number | null;
  hysteresisMarginPct: string | null;
  tickIntervalMs: number | null;
  unwindIntervalMs: number | null;
  periodicRepostIntervalMs: number | null;
  preEventFakThresholdHours: string | null;
  maxDumpSlippage: string | null;
  // Top-level operating mode. "normal" runs the full LP loop; "unwind_only"
  // disables the reward-scanner / lp-spread / order-manager engines so the
  // bot stops quoting and only drains existing positions via the unwind
  // engine. Null = legacy row (column added 2026-05) → falls back to
  // "normal" in the bot's config-loader.
  operatingMode: "normal" | "unwind_only" | null;
};

type ControlRow = {
  status: BotStatus;
  pendingCommand: string | null;
  lastStartedAt: string | null;
  lastStoppedAt: string | null;
  crashReason: string | null;
};

type ApiResponse = {
  config: ConfigRow | null;
  control: ControlRow;
};

// ─── Empty form (shown when no DB config exists) ──────────────────────────────

const EMPTY: ConfigRow = {
  depthShieldMultiplier: "",
  depthShieldMinUsdc: "",
  depthShieldTolerancePct: null,
  stopLossThreshold: "",
  totalCapital: "",
  bypassMinOrderSizeCheck: false,
  orderSizingTolerancePct: null,
  pollIntervalMs: null,
  fastScanIntervalMs: null,
  minRatePerDay: "",
  maxActiveMarkets: null,
  scannerMode: null,
  skipMarketsStartingWithinHours: null,
  absentScanTolerance: null,
  hysteresisMarginPct: null,
  tickIntervalMs: null,
  unwindIntervalMs: null,
  periodicRepostIntervalMs: null,
  preEventFakThresholdHours: null,
  maxDumpSlippage: null,
  operatingMode: null,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

function fmtUptime(isoString: string): string {
  const secs = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// ─── Ms conversion hint ───────────────────────────────────────────────────────

function fmtMsHint(ms: number | null | string): string | null {
  const val = typeof ms === "string" ? parseFloat(ms) : ms;
  if (val === null || val === undefined || isNaN(val as number) || (val as number) <= 0) return null;
  const totalSec = Math.round((val as number) / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remainMins = mins % 60;
  return remainMins > 0 ? `${hours}h ${remainMins}m` : `${hours}h`;
}

function MsHint({ ms }: { ms: number | null | string }): React.JSX.Element | null {
  const hint = fmtMsHint(ms);
  if (!hint) return null;
  return <p className="mt-1 text-xs text-muted-foreground tabular-nums">≈ {hint}</p>;
}

// ─── Hours conversion hint ────────────────────────────────────────────────────
//
// For inputs expressed in hours that the operator may set to large values
// (e.g. 336 = 14 days for season-winner markets), surfaces the days
// equivalent in the same "≈ Nd Hh" style as MsHint. Sub-24h values are
// shown as-is — no point cluttering the field with "≈ 6h" when the field
// itself shows 6.

function fmtHoursHint(hours: number | null | string): string | null {
  const val = typeof hours === "string" ? parseFloat(hours) : hours;
  if (val === null || val === undefined || isNaN(val as number) || (val as number) < 24) return null;
  const totalHours = val as number;
  const days = Math.floor(totalHours / 24);
  const remainHours = totalHours - days * 24;
  if (remainHours === 0) return `${days}d`;
  // Round residual to one decimal so 0.5h fields still read naturally
  // ("14d 0.5h" rather than "14d 0.5000000h"). Whole-hour values stay
  // integer.
  const remainStr = Number.isInteger(remainHours) ? remainHours.toString() : remainHours.toFixed(1);
  return `${days}d ${remainStr}h`;
}

function HoursHint({ hours }: { hours: number | null | string }): React.JSX.Element | null {
  const hint = fmtHoursHint(hours);
  if (!hint) return null;
  return <p className="mt-1 text-xs text-muted-foreground tabular-nums">≈ {hint}</p>;
}

// ─── Field component ──────────────────────────────────────────────────────────

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint: string;
  error?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[1fr_220px] sm:items-start sm:gap-4">
      <div>
        <span className={cn("text-sm font-medium", error ? "text-destructive" : "text-foreground")}>{label}</span>
        <p className="mt-0.5 text-xs text-muted-foreground leading-relaxed">{hint}</p>
      </div>
      <div className="sm:pt-0.5">
        {children}
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
    </div>
  );
}

const inputCls = cn(
  "h-8 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground",
  "placeholder:text-muted-foreground",
  "focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-1",
  "transition-colors",
);

// ─── Status badge ─────────────────────────────────────────────────────────────

function StatusBadge({ status }: { status: BotStatus }): React.JSX.Element {
  const configs: Record<BotStatus, { label: string; cls: string; dot: string }> = {
    running:    { label: "Running",    cls: "bg-green-50 text-green-700 ring-green-600/20 dark:bg-green-950 dark:text-green-400 dark:ring-green-500/30",    dot: "bg-green-500" },
    paused:     { label: "Paused",     cls: "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950 dark:text-red-400 dark:ring-red-500/30",                dot: "bg-red-500" },
    restarting: { label: "Restarting", cls: "bg-blue-50 text-blue-700 ring-blue-600/20 dark:bg-blue-950 dark:text-blue-400 dark:ring-blue-500/30",          dot: "bg-blue-500 animate-pulse" },
    crashed:    { label: "Crashed",    cls: "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950 dark:text-red-400 dark:ring-red-500/30",                dot: "bg-red-500" },
    stopped:    { label: "Stopped",    cls: "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950 dark:text-red-400 dark:ring-red-500/30",                dot: "bg-red-500" },
  };
  const { label, cls, dot } = configs[status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-sm font-medium ring-1 ring-inset", cls)}>
      <span className={cn("h-1.5 w-1.5 rounded-full", dot)} />
      {label}
    </span>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export function SettingsView(): React.JSX.Element {
  const router = useRouter();
  const { data, mutate } = useSWR<ApiResponse>("/api/config", fetcher, {
    refreshInterval: 5000,
  });

  const [form, setForm] = useState<ConfigRow>(EMPTY);
  const [hasDbConfig, setHasDbConfig] = useState<boolean | null>(null); // null = loading
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [controlling, setControlling] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Populate form once data arrives
  useEffect(() => {
    if (!data) return;
    if (data.config) {
      setHasDbConfig(true);
      setForm(data.config);
    } else {
      setHasDbConfig(false);
      setForm(EMPTY);
    }
  }, [data?.config]); // intentionally omitting setForm/setHasDbConfig — stable setters

  const control: ControlRow = data?.control ?? {
    status: "stopped",
    pendingCommand: null,
    lastStartedAt: null,
    lastStoppedAt: null,
    crashReason: null,
  };

  // ── Helpers ──────────────────────────────────────────────────────────

  const clearError = (key: string) =>
    setErrors((prev) => { const next = { ...prev }; delete next[key]; return next; });

  const str = (key: keyof ConfigRow) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    clearError(key);
  };

  const handleBool = (key: keyof ConfigRow) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.checked }));

  const numField = (key: keyof ConfigRow) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [key]: e.target.value === "" ? null : Number(e.target.value) }));
    clearError(key);
  };

  // ── Bot control ──────────────────────────────────────────────────────

  const sendCommand = async (command: "pause" | "resume" | "restart") => {
    setControlling(command);
    try {
      await fetch("/api/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command }),
      });
      await mutate();
    } finally {
      setControlling(null);
    }
  };

  // ── Validation ───────────────────────────────────────────────────────

  const validate = (): Record<string, string> => {
    const errs: Record<string, string> = {};
    const n = (v: string | null | number | undefined) => Number(v);
    const pos  = (key: string, v: string | null | number | undefined, label: string) => {
      if (!v || n(v) <= 0) errs[key] = `${label} must be greater than 0`;
    };
    const gte  = (key: string, v: string | null | number | undefined, min: number, label: string) => {
      if (v === null || v === undefined || v === "" || n(v) < min)
        errs[key] = `${label} must be at least ${min}`;
    };
    const range = (key: string, v: string | null | number | undefined, min: number, max: number, label: string) => {
      const val = n(v);
      if (v === null || v === undefined || v === "" || val < min || val > max)
        errs[key] = `${label} must be between ${min} and ${max}`;
    };

    pos("depthShieldMultiplier",       form.depthShieldMultiplier,       "Depth shield multiplier");
    pos("depthShieldMinUsdc",          form.depthShieldMinUsdc,          "Depth shield min");
    // Tolerance is optional in the DB; null/empty = fall back to default.
    // When set, must lie in [0, 0.5] — a tolerance ≥ 50% would silently
    // hollow out the shield gate and the operator should set the multiplier
    // to 0 instead if they want the gate disabled.
    if (form.depthShieldTolerancePct !== null && form.depthShieldTolerancePct !== "") {
      const v = Number(form.depthShieldTolerancePct);
      if (Number.isNaN(v) || v < 0 || v > 0.5) {
        errs["depthShieldTolerancePct"] = "Tolerance must be between 0 and 0.5";
      }
    }
    range("stopLossThreshold",           form.stopLossThreshold,  0.001, 1,  "Stop-loss threshold");
    pos("totalCapital",                form.totalCapital,                "Total capital");
    pos("pollIntervalMs",              form.pollIntervalMs,              "Poll interval");
    pos("fastScanIntervalMs",          form.fastScanIntervalMs,          "Fast scan interval");
    pos("minRatePerDay",               form.minRatePerDay,               "Min rate per day");
    gte("maxActiveMarkets",            form.maxActiveMarkets,  1,        "Max active markets");
    // scannerMode is a select with two valid values. Defends against the
    // form ever holding a stale value from a different schema or a hand-
    // crafted POST.
    if (form.scannerMode !== null && form.scannerMode !== "sports" && form.scannerMode !== "all") {
      errs["scannerMode"] = "Scanner mode must be 'sports' or 'all'";
    }
    // operatingMode is a radio group with two valid values; null falls back
    // to the bot's hardcoded default in the loader. Catch out-of-band values
    // before they reach the API route.
    if (form.operatingMode !== null && form.operatingMode !== "normal" && form.operatingMode !== "unwind_only") {
      errs["operatingMode"] = "Operating mode must be 'normal' or 'unwind_only'";
    }
    gte("skipMarketsStartingWithinHours", form.skipMarketsStartingWithinHours, 0, "Skip markets starting within");
    gte("absentScanTolerance",         form.absentScanTolerance, 1,      "Absent scan tolerance");
    range("hysteresisMarginPct",       form.hysteresisMarginPct, 0, 100, "Hysteresis margin");
    pos("tickIntervalMs",              form.tickIntervalMs,              "Tick interval");
    pos("unwindIntervalMs",            form.unwindIntervalMs,            "Unwind interval");

    // Pre-event FAK threshold: empty/null = use default, 0 = gate disabled,
    // otherwise must be a non-negative number ≤ 48 (anything beyond a couple
    // of days is meaningless because positions are time-bounded by
    // fallbackAbsoluteTimeoutMs anyway).
    if (form.preEventFakThresholdHours !== null && form.preEventFakThresholdHours !== "") {
      const v = Number(form.preEventFakThresholdHours);
      if (Number.isNaN(v) || v < 0 || v > 48) {
        errs["preEventFakThresholdHours"] = "Pre-event FAK threshold must be between 0 and 48 hours";
      }
    }

    // FAK slippage: empty/null = use default, otherwise must lie in [0, 0.5].
    // Cross-validate against stopLossThreshold — bot's validateConfig caps
    // the COMBINED sum strictly below 0.5 so a pair that sums ≥ 0.5 would
    // fail at boot. Fail fast in the UI instead.
    if (form.maxDumpSlippage !== null && form.maxDumpSlippage !== "") {
      const v = Number(form.maxDumpSlippage);
      if (Number.isNaN(v) || v < 0 || v > 0.5) {
        errs["maxDumpSlippage"] = "FAK slippage must be between 0 and 0.5";
      } else if (!errs["stopLossThreshold"] && form.stopLossThreshold !== "") {
        const sl = Number(form.stopLossThreshold);
        if (!Number.isNaN(sl) && sl + v >= 0.5) {
          errs["maxDumpSlippage"] = `Stop-loss (${sl}) + FAK slippage (${v}) = ${sl + v} — must be < 0.5`;
        }
      }
    }

    // Periodic repost: null/empty = use default, 0 = disabled, otherwise must be >=1000ms.
    if (form.periodicRepostIntervalMs !== null && form.periodicRepostIntervalMs !== undefined) {
      const v = Number(form.periodicRepostIntervalMs);
      if (v !== 0 && v < 1000) {
        errs["periodicRepostIntervalMs"] = "Periodic repost interval must be 0 (disabled) or at least 1000 ms";
      }
    }

    // Cross-field: fast scan must be shorter than slow scan
    const fast = n(form.fastScanIntervalMs);
    const poll = n(form.pollIntervalMs);
    if (!errs["fastScanIntervalMs"] && !errs["pollIntervalMs"] && fast >= poll) {
      errs["fastScanIntervalMs"] = "Fast scan interval must be shorter than the poll interval";
    }

    return errs;
  };

  // ── Save ─────────────────────────────────────────────────────────────

  const handleSave = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const errs = validate();
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;
    setSaving(true);
    setSaveResult(null);
    try {
      // allowedTagSlugs is hardcoded in the bot — not part of the saveable form.
      const payload = { ...form };
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        setSaveResult({ ok: true, msg: "Config saved — bot is restarting to apply changes." });
        await mutate();
      } else {
        const err = (await res.json()) as { error?: string };
        setSaveResult({ ok: false, msg: err.error ?? "Save failed" });
      }
    } catch {
      setSaveResult({ ok: false, msg: "Network error" });
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  };

  // ── UI ───────────────────────────────────────────────────────────────

  const isRunning = control.status === "running";

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      {/* Page header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-foreground">Settings</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Configure the bot and control the supervisor.
          </p>
        </div>
        <button
          onClick={() => void handleLogout()}
          className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors"
        >
          <LogOut className="h-4 w-4" />
          Sign out
        </button>
      </div>

      {/* ── Bot control card ───────────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">Bot control</CardTitle>
            {control.lastStartedAt && isRunning && (
              <span className="text-xs text-muted-foreground">
                Up for {fmtUptime(control.lastStartedAt)}
              </span>
            )}
            {control.lastStoppedAt && control.status === "paused" && (
              <span className="text-xs text-muted-foreground">
                Paused for {fmtUptime(control.lastStoppedAt)}
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex flex-col gap-0.5">
              <StatusBadge status={control.status} />
              {control.status === "crashed" && control.crashReason && (
                <span className="flex items-center gap-1 mt-1 text-xs text-destructive">
                  <XCircle className="h-3 w-3" />
                  {control.crashReason}
                </span>
              )}
            </div>

            {/* Single pause / resume toggle */}
            <button
              type="button"
              disabled={!!controlling || control.status === "restarting"}
              onClick={() => void sendCommand(isRunning ? "pause" : "resume")}
              className={cn(
                "flex items-center gap-1.5 rounded-md px-4 py-2 text-sm font-medium transition-colors",
                "focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-1",
                "disabled:opacity-50 disabled:cursor-not-allowed",
                isRunning
                  ? "bg-secondary text-foreground hover:bg-secondary/70"
                  : "bg-primary text-primary-foreground hover:opacity-90",
              )}
            >
              {controlling === "pause" || controlling === "resume" ? (
                <RefreshCw className="h-4 w-4 animate-spin" />
              ) : isRunning ? (
                <Pause className="h-4 w-4" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              {isRunning ? "Pause" : "Resume"}
            </button>
          </div>

          {control.pendingCommand && (
            <p className="text-xs text-muted-foreground">
              Pending: <strong>{control.pendingCommand}</strong> — supervisor will act within a few seconds.
            </p>
          )}
        </CardContent>
      </Card>

      {/* No-config notice */}
      {hasDbConfig === false && (
        <div className="flex items-start gap-2 rounded-md border border-yellow-200 bg-yellow-50 px-3 py-2.5 text-sm text-yellow-800 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-300">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          The bot hasn't started yet. Start the bot once to seed the default config, then you can edit it here.
        </div>
      )}

      {/* ── Config form ────────────────────────────────────────────── */}
      <form onSubmit={(e) => void handleSave(e)} className={cn("space-y-6", hasDbConfig === false && "pointer-events-none opacity-40")}>

        {/* Operating mode — radio group, gates the quoting engines */}
        <Section title="Operating mode">
          <Field
            label="Mode"
            hint={
              "Normal — full LP behaviour: the reward scanner discovers markets, the LP-spread and order-manager engines place + maintain quotes, and the unwind engine drains any fills. " +
              "Unwind only — quoting is OFF. The reward-scanner / LP-spread / order-manager engines are not started, so no new quotes are placed. The unwind engine still drains existing positions to exit, and the periodic orphan reconciler cancels any LP orders that were live at the moment of the flip (typically within ~60s of save+restart). Use this to wind the bot down without stopping the process."
            }
            error={errors["operatingMode"]}
          >
            <div className="flex flex-col gap-2">
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="operatingMode"
                  value="normal"
                  className="mt-0.5 h-4 w-4 accent-primary"
                  checked={(form.operatingMode ?? "normal") === "normal"}
                  onChange={() => {
                    setForm({ ...form, operatingMode: "normal" });
                    clearError("operatingMode");
                  }}
                />
                <span className="text-sm text-foreground leading-tight">
                  <span className="font-medium">Normal</span>
                  <span className="block text-xs text-muted-foreground">Quote markets + unwind fills.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="operatingMode"
                  value="unwind_only"
                  className="mt-0.5 h-4 w-4 accent-primary"
                  checked={form.operatingMode === "unwind_only"}
                  onChange={() => {
                    setForm({ ...form, operatingMode: "unwind_only" });
                    clearError("operatingMode");
                  }}
                />
                <span className="text-sm text-foreground leading-tight">
                  <span className="font-medium">Unwind only</span>
                  <span className="block text-xs text-muted-foreground">Stop quoting. Drain existing positions only.</span>
                </span>
              </label>
            </div>
          </Field>
        </Section>

        {/* LP Strategy */}
        <Section title="LP Strategy">
          <Field
            label="Depth shield multiplier (×)"
            hint="Fraction of 24-hour bid-consuming volume used as the depth shield threshold. Larger values require more USDC queued ahead before the bot places at the best bid."
            error={errors["depthShieldMultiplier"]}
          >
            <input className={inputCls} type="number" step="any" min="0.001" required
              value={form.depthShieldMultiplier} onChange={str("depthShieldMultiplier")} placeholder="0.3" />
          </Field>
          <Field
            label="Depth shield min (USDC)"
            hint="Minimum depth threshold regardless of the volume multiplier. Acts as a floor so thinly-traded markets still get a meaningful shield."
            error={errors["depthShieldMinUsdc"]}
          >
            <input className={inputCls} type="number" step="1" min="1" required
              value={form.depthShieldMinUsdc} onChange={str("depthShieldMinUsdc")} placeholder="500" />
          </Field>
          <Field
            label="Depth shield tolerance"
            hint="Fraction by which the strict shield is relaxed at gate / placement sites only — markets are admitted and quotes placed when in-zone depth is at least (1 − tolerance) × shield. Absorbs the wobble between the scanner's depth read and the order-manager's re-check that used to leave markets in a zombie 'admitted but never quoted' state. Persisted shield metric and tooltip stay strict. Empty = use default (0.20). 0 = strict gate. Must be ≤ 0.5."
            error={errors["depthShieldTolerancePct"]}
          >
            <input className={inputCls} type="number" step="0.01" min="0" max="0.5"
              value={form.depthShieldTolerancePct ?? ""} onChange={str("depthShieldTolerancePct")} placeholder="0.2" />
          </Field>
        </Section>

        {/* Order Sizing */}
        <Section title="Order sizing">
          <Field
            label="Total capital (USDC)"
            hint="Total USDC available for the bot to deploy across all active markets. Divided equally among the active market slots."
            error={errors["totalCapital"]}
          >
            <input className={inputCls} type="number" step="1" min="1" required
              value={form.totalCapital} onChange={str("totalCapital")} placeholder="1000" />
          </Field>
          <Field
            label="Bypass min order size check"
            hint="When enabled, the bot ignores the exchange's minimum order size requirement. Useful for testing with small capital, but may result in rejected orders."
          >
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" className="h-4 w-4 rounded border-input accent-primary"
                checked={form.bypassMinOrderSizeCheck} onChange={handleBool("bypassMinOrderSizeCheck")} />
              <span className="text-sm text-foreground">Enable bypass</span>
            </label>
          </Field>
          <Field
            label="Order size tolerance (0–1)"
            hint="Fractional tolerance when comparing a resting order's size to the desired size. Within this band the bot keeps the existing order rather than cancelling and replacing. 0.10 = allow up to 10% drift before re-quoting. Prevents cancel/replace storms from small capital-per-market oscillations."
            error={errors["orderSizingTolerancePct"]}
          >
            <input className={inputCls} type="number" step="0.01" min="0" max="0.5"
              value={form.orderSizingTolerancePct ?? ""} onChange={str("orderSizingTolerancePct")} placeholder="0.10" />
          </Field>
        </Section>

        {/* Reward Scanner */}
        <Section title="Reward scanner">
          <Field
            label="Scanner mode"
            hint={
              "Sports — restrict the candidate pool to the bot's hardcoded " +
              "sports/esports tag list (one rewards-API call per slug). " +
              "Default; matches the original strategy of LP'ing time-bounded " +
              "events. All — drop the tag filter and consider every reward-" +
              "eligible market on Polymarket. Downstream filters (no_event_" +
              "schedule, deadline checks) still cull markets that lack a " +
              "settlement time. Switch to All to widen the candidate pool " +
              "when sports are quiet."
            }
            error={errors["scannerMode"]}
          >
            <select
              className={inputCls}
              value={form.scannerMode ?? "sports"}
              onChange={(e) => setForm({ ...form, scannerMode: e.target.value as "sports" | "all" })}
            >
              <option value="sports">Sports</option>
              <option value="all">All</option>
            </select>
          </Field>
          <Field
            label="Poll interval (ms)"
            hint="How often the reward scanner checks Polymarket for new or updated reward markets."
            error={errors["pollIntervalMs"]}
          >
            <input className={inputCls} type="number" step="1000" min="1000" required
              value={form.pollIntervalMs ?? ""} onChange={numField("pollIntervalMs")} placeholder="300000" />
            <MsHint ms={form.pollIntervalMs} />
          </Field>
          <Field
            label="Fast scan interval (ms)"
            hint="Faster polling interval for monitoring active markets more closely. Must be shorter than the poll interval."
            error={errors["fastScanIntervalMs"]}
          >
            <input className={inputCls} type="number" step="1000" min="1000" required
              value={form.fastScanIntervalMs ?? ""} onChange={numField("fastScanIntervalMs")} placeholder="—" />
            <MsHint ms={form.fastScanIntervalMs} />
          </Field>
          <Field
            label="Min rate per day (USDC)"
            hint="Minimum daily reward rate a market must offer to be considered. Markets below this threshold are ignored."
            error={errors["minRatePerDay"]}
          >
            <input className={inputCls} type="number" step="0.1" min="0.1" required
              value={form.minRatePerDay} onChange={str("minRatePerDay")} placeholder="5" />
          </Field>
          <Field
            label="Max active markets"
            hint="Maximum number of markets the bot will quote simultaneously. Total capital is split equally across this many slots."
            error={errors["maxActiveMarkets"]}
          >
            <input className={inputCls} type="number" step="1" min="1" required
              value={form.maxActiveMarkets ?? ""} onChange={numField("maxActiveMarkets")} placeholder="5" />
          </Field>
          <Field
            label="Skip markets starting within (hours)"
            hint="Skip markets whose event start time is sooner than this many hours away. Helps avoid adverse selection near live events."
            error={errors["skipMarketsStartingWithinHours"]}
          >
            <input className={inputCls} type="number" step="0.5" min="0"
              value={form.skipMarketsStartingWithinHours ?? ""} onChange={str("skipMarketsStartingWithinHours")} placeholder="—" />
            <HoursHint hours={form.skipMarketsStartingWithinHours} />
          </Field>
          <Field
            label="Absent scan tolerance (runs)"
            hint="Consecutive scanner runs a market can be missing from the API before the bot automatically removes it."
            error={errors["absentScanTolerance"]}
          >
            <input className={inputCls} type="number" step="1" min="1"
              value={form.absentScanTolerance ?? ""} onChange={numField("absentScanTolerance")} placeholder="—" />
          </Field>
          <Field
            label="Hysteresis margin (%)"
            hint="Buffer around the activation threshold to reduce add/remove churn. A market must exceed minRatePerDay by this margin to enter, and fall below by this margin to be removed."
            error={errors["hysteresisMarginPct"]}
          >
            <input className={inputCls} type="number" step="0.1" min="0" max="100"
              value={form.hysteresisMarginPct ?? ""} onChange={str("hysteresisMarginPct")} placeholder="—" />
          </Field>
        </Section>

        {/* Timing */}
        <Section title="Timing">
          <Field
            label="Tick interval (ms)"
            hint="How often the main bot loop processes pending work — spread recalculation, order management."
            error={errors["tickIntervalMs"]}
          >
            <input className={inputCls} type="number" step="100" min="100" required
              value={form.tickIntervalMs ?? ""} onChange={numField("tickIntervalMs")} placeholder="5000" />
            <MsHint ms={form.tickIntervalMs} />
          </Field>
          <Field
            label="Periodic repost interval (ms)"
            hint="Cancel + re-place orders per market on this cadence, offset by a deterministic [1, intervalSec-1] second slot per market so the fleet isn't synced and no market fires at :00. Bounds FIFO-queue staleness when other LPs cancel ahead of us without a WS notification. Leave empty to use the default (30000 ms). Set to 0 to disable."
            error={errors["periodicRepostIntervalMs"]}
          >
            <input className={inputCls} type="number" step="1000" min="0"
              value={form.periodicRepostIntervalMs ?? ""} onChange={numField("periodicRepostIntervalMs")} placeholder="30000" />
            <MsHint ms={form.periodicRepostIntervalMs} />
          </Field>
        </Section>

        {/* Unwind engine */}
        <Section title="Unwind engine">
          <Field
            label="Unwind interval (ms)"
            hint="How often the unwind engine polls for acquired YES inventory. The tick cadence doubles as the retry interval — partial fills and slippage rejections roll forward to the next tick."
            error={errors["unwindIntervalMs"]}
          >
            <input className={inputCls} type="number" step="100" min="100" required
              value={form.unwindIntervalMs ?? ""} onChange={numField("unwindIntervalMs")} placeholder="5000" />
            <MsHint ms={form.unwindIntervalMs} />
          </Field>
          <Field
            label="Stop-loss threshold (0–1)"
            hint="Maximum acceptable unrealized loss as a fraction of fill price. When best bid drops below fillPrice × (1 − threshold), the engine stops the passive ASK and sweeps the book with a FAK (stop-loss). Example: 0.05 = trigger FAK when the best bid is ≥ 5% below entry. (Taker fees are ignored — maker rebates offset them on net.)"
            error={errors["stopLossThreshold"]}
          >
            <input className={inputCls} type="number" step="any" min="0.001" max="1" required
              value={form.stopLossThreshold} onChange={str("stopLossThreshold")} placeholder="0.05" />
          </Field>
          <Field
            label="FAK slippage (0–0.5)"
            hint="Slippage allowance BELOW the stop-loss trigger. Drives the FAK limit price the engine signs on every retry tick: fillPrice × (1 − stopLossThreshold − FAKslippage). Combined with stop-loss this is the maximum loss per token sold on adverse moves — at the defaults of 0.075 + 0.05, the FAK never fills below 87.5% of fill price (the matching engine refuses any bid below the limit; on a hostile book the order returns 0 fills and we retry next tick). The same floor applies to ALL Phase-2 trigger paths (panic / pre-event / fallback / market-removed). Empty = hardcoded default (0.05). Tune larger to clear deeper spikes; tune smaller to hold the line tighter at the cost of capital pinned for longer. Sum (stop-loss + slippage) must stay below 0.5 — otherwise the bot fails to boot."
            error={errors["maxDumpSlippage"]}
          >
            <input className={inputCls} type="number" step="any" min="0" max="0.5"
              value={form.maxDumpSlippage ?? ""} onChange={str("maxDumpSlippage")} placeholder="0.05" />
          </Field>
          <Field
            label="Pre-event FAK threshold (hours)"
            hint="When an open position's market starts within this many hours, the unwind engine abandons the passive ASK and FAKs the bid book. Independent of the scanner's skip-quoting window — set this lower than that one to hold positions closer to event start (relying on the stop-loss above for downside protection). 0 disables this gate entirely (Phase 2 then fires only on stop-loss / market-removed / shutdown)."
            error={errors["preEventFakThresholdHours"]}
          >
            <input className={inputCls} type="number" step="any" min="0" max="48"
              value={form.preEventFakThresholdHours ?? ""} onChange={str("preEventFakThresholdHours")} placeholder="8" />
            <HoursHint hours={form.preEventFakThresholdHours} />
          </Field>
        </Section>

        {/* Save result */}
        {saveResult && (
          <div className={cn(
            "flex items-start gap-2 rounded-md px-3 py-2.5 text-sm",
            saveResult.ok
              ? "bg-green-50 text-green-700 dark:bg-green-950 dark:text-green-300"
              : "bg-destructive/10 text-destructive",
          )}>
            {saveResult.ok
              ? <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
              : <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />}
            {saveResult.msg}
          </div>
        )}

        {/* Submit */}
        <div className="flex justify-end pb-4">
          <button
            type="submit"
            disabled={saving}
            className={cn(
              "flex items-center gap-2 rounded-md bg-primary px-5 py-2 text-sm font-medium text-primary-foreground",
              "hover:opacity-90 transition-opacity",
              "focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-1",
              "disabled:opacity-50 disabled:cursor-not-allowed",
            )}
          >
            {saving ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {saving ? "Saving…" : "Save & restart"}
          </button>
        </div>
      </form>
    </div>
  );
}

// ─── Section wrapper ──────────────────────────────────────────────────────────

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">{children}</CardContent>
    </Card>
  );
}
