/**
 * Formatting helpers shared across the web UI.
 */
import type { Usage } from "@hipide/shared";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "just now", "5m ago", "3h ago", "2d ago", "Mar 4", "Mar 4, 2024" */
export function relativeTime(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return "";
  const diff = now - ts;
  if (diff < 0) {
    const f = -diff;
    if (f < MIN) return "in a moment";
    if (f < HOUR) return `in ${Math.round(f / MIN)}m`;
    if (f < DAY) return `in ${Math.round(f / HOUR)}h`;
    return `in ${Math.round(f / DAY)}d`;
  }
  if (diff < 45_000) return "just now";
  if (diff < HOUR) return `${Math.max(1, Math.round(diff / MIN))}m ago`;
  if (diff < DAY) return `${Math.round(diff / HOUR)}h ago`;
  if (diff < 7 * DAY) return `${Math.round(diff / DAY)}d ago`;
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** Compact relative time without "ago": "now", "5m", "3h", "2d", "Mar 4" */
export function shortTime(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return "";
  const diff = Math.max(0, now - ts);
  if (diff < MIN) return "now";
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "14:05" or "Mar 4, 14:05" */
export function clockTime(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (isSameDay(ts, now)) return time;
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

export function fullDateTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function isSameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

export type DayBucket = "today" | "yesterday" | "week" | "earlier";

export function dayBucket(ts: number, now = Date.now()): DayBucket {
  const today = startOfDay(now);
  if (ts >= today) return "today";
  if (ts >= today - DAY) return "yesterday";
  if (ts >= today - 7 * DAY) return "week";
  return "earlier";
}

/** 1536 -> "1.5 KB" */
export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes == null || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : digits)} ${units[i]}`;
}

/** 1234 -> "1.2k", 2_500_000 -> "2.5M" */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

/** 0.0123 -> "$0.012", 1.5 -> "$1.50" */
export function formatCost(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return "";
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/** "1.2k in · 340 out · $0.012" */
export function formatUsage(u: Usage | null | undefined): string {
  if (!u) return "";
  const parts = [`${formatTokens(u.inputTokens)} in`, `${formatTokens(u.outputTokens)} out`];
  if (u.costUsd != null) parts.push(formatCost(u.costUsd));
  return parts.join(" · ");
}

export function sumUsage(list: Array<Usage | null | undefined>): Usage {
  const out: Usage = { inputTokens: 0, outputTokens: 0 };
  let cost: number | undefined;
  for (const u of list) {
    if (!u) continue;
    out.inputTokens += u.inputTokens || 0;
    out.outputTokens += u.outputTokens || 0;
    if (u.costUsd != null) cost = (cost ?? 0) + u.costUsd;
  }
  if (cost != null) out.costUsd = cost;
  return out;
}

/** 65_000 -> "1m 5s" */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function pluralize(n: number, word: string, plural = word + "s"): string {
  return `${n} ${n === 1 ? word : plural}`;
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + "…" : s;
}

/** last path segment, works with / and \ */
export function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function dirname(p: string): string {
  const norm = p.replace(/[\\/]+$/, "");
  const i = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return i <= 0 ? "" : norm.slice(0, i);
}

/** Shorten a long absolute path for display: "D:\…\apps\web" */
export function shortPath(p: string, keep = 2): string {
  const sep = p.includes("\\") ? "\\" : "/";
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length <= keep + 1) return p;
  const head = /^[a-zA-Z]:$/.test(parts[0]!) ? parts[0] : p.startsWith("/") ? "" : parts[0];
  return `${head}${sep}…${sep}${parts.slice(-keep).join(sep)}`;
}
