import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function fmtUsdc(n: number, sign = false): string {
  const prefix = sign && n > 0 ? "+" : "";
  return `${prefix}$${Math.abs(n).toFixed(2)}`;
}

export function fmtPct(n: number, decimals = 1): string {
  return `${(n * 100).toFixed(decimals)}%`;
}

export function fmtCents(price: number): string {
  return `${(price * 100).toFixed(1)}¢`;
}

export function fmtRelTime(isoString: string): string {
  const diff = Date.now() - new Date(isoString).getTime();
  const secs = Math.floor(diff / 1_000);
  if (secs < 60) return `${secs.toString()}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins.toString()}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours.toString()}h ago`;
  return `${Math.floor(hours / 24).toString()}d ago`;
}

/**
 * Format a token/share size with K suffix for 4-digit+ numbers.
 * e.g. 1245.6 → "1.2k", 980.5 → "981", 42 → "42"
 */
export function fmtTokenSize(n: number): string {
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return n.toFixed(0);
}

export function fmtCountdown(isoString: string): string {
  const diff = new Date(isoString).getTime() - Date.now();
  if (diff <= 0) return "started";
  const secs = Math.floor(diff / 1_000);
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days.toString()}d ${(hours % 24).toString()}h`;
  if (hours > 0) return `${hours.toString()}h ${(mins % 60).toString()}m`;
  return `${mins.toString()}m ${(secs % 60).toString()}s`;
}
