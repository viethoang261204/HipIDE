/** Usage: plan limits of subscriptions, tokens per day, and tables by model, account, agent and chat. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import type { AccountLimits, LimitWindow, UsageRow, UsageThreadRow } from "@hipide/shared";
import { onEvent, rpc } from "@/lib/rpc";
import { openThread } from "@/lib/actions";
import { useApp } from "@/stores/app";
import { useAccounts } from "@/stores/data";
import { Button, Spinner, cn } from "@/components/ui";
import { AgentAvatar } from "@/components/ui";
import { ModelIcon, ProviderLogo } from "@/components/AiIcon";
import { errMsg } from "./common";

type Range = 1 | 7 | 30 | 0;
const RANGES: Array<[Range, string]> = [
  [1, "Hôm nay"],
  [7, "7 ngày"],
  [30, "30 ngày"],
  [0, "Tất cả"],
];

type Sums = Pick<UsageRow, "runs" | "inputTokens" | "cachedTokens" | "outputTokens" | "costUsd">;
const ZERO: Sums = { runs: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null };
const add = (a: Sums, b: Sums): Sums => ({
  runs: a.runs + b.runs,
  inputTokens: a.inputTokens + b.inputTokens,
  cachedTokens: a.cachedTokens + b.cachedTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  costUsd: a.costUsd == null && b.costUsd == null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
});
const tokens = (s: Sums) => s.inputTokens + s.outputTokens;

const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : n.toLocaleString("en-US"));
const money = (n: number | null) => (n == null ? "–" : n > 0 && n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
const dayLabel = (day: string) => `${Number(day.slice(8))}/${Number(day.slice(5, 7))}`;

interface Group extends Sums {
  key: string;
  first: UsageRow;
}
function groupBy(rows: UsageRow[], key: (r: UsageRow) => string): Group[] {
  const map = new Map<string, Group>();
  for (const r of rows) {
    const k = key(r);
    const g = map.get(k);
    map.set(k, g ? { ...g, ...add(g, r) } : { ...ZERO, ...add(ZERO, r), key: k, first: r });
  }
  return [...map.values()].sort((a, b) => tokens(b) - tokens(a));
}

export function UsageTab() {
  const [range, setRange] = useState<Range>(7);
  const [data, setData] = useState<{ rows: UsageRow[]; threads: UsageThreadRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    rpc("usage.summary", range ? { days: range } : {}).then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e) => setError(errMsg(e)),
    );
  }, [range]);

  useEffect(() => {
    load();
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = onEvent("run.updated", (r) => {
      if (!r.endedAt) return;
      clearTimeout(t);
      t = setTimeout(load, 800);
    });
    return () => {
      off();
      clearTimeout(t);
    };
  }, [load]);

  const total = useMemo(() => (data?.rows ?? []).reduce<Sums>(add, ZERO), [data]);

  return (
    <div className="space-y-8 pb-6">
      <Limits />

      <section>
        <div className="mb-3 flex items-center gap-3">
          <h2 className="flex-1 text-[14px] font-semibold">Đã dùng trong HipIDE</h2>
          <div className="flex rounded-md border border-line" role="group" aria-label="Khoảng thời gian">
            {RANGES.map(([v, l]) => (
              <button key={v} type="button" aria-pressed={range === v} onClick={() => setRange(v)} className={cn("h-6 px-2.5 text-[12px] first:rounded-l-md last:rounded-r-md", range === v ? "bg-hover text-fg" : "text-muted hover:text-fg")}>
                {l}
              </button>
            ))}
          </div>
        </div>

        {error && <p className="text-[13px] text-err">Không tải được bảng usage: {error}</p>}
        {!data && !error && <Spinner className="text-muted" />}
        {data && (
          <>
            <dl className="mb-4 grid grid-cols-2 gap-y-3 border-y border-line py-3 sm:grid-cols-5">
              <Figure label="Tổng token" value={compact(tokens(total))} />
              <Figure label="Input" value={compact(total.inputTokens)} />
              <Figure label="Trong đó từ cache" value={total.inputTokens ? `${Math.round((total.cachedTokens / total.inputTokens) * 100)}%` : "–"} />
              <Figure label="Output" value={compact(total.outputTokens)} />
              <Figure label="Giá quy đổi" value={money(total.costUsd)} />
            </dl>
            {data.rows.length === 0 ? (
              <p className="py-6 text-[13px] text-muted">Chưa có lượt chạy nào trong khoảng này.</p>
            ) : (
              <>
                {range !== 1 && <DayChart rows={data.rows} range={range} />}
                <Tables rows={data.rows} threads={data.threads} total={total} />
              </>
            )}
            <p className="mt-4 text-[12px] leading-relaxed text-muted">
              Giá là số quy đổi theo bảng giá API do nhà cung cấp báo về. Tài khoản gói tháng không bị trừ số tiền này, API mua ngoài tính theo giá của bên bán. Dấu – nghĩa là nhà cung cấp không báo giá.
            </p>
          </>
        )}
      </section>
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[12px] text-muted">{label}</dt>
      <dd className="mt-0.5 text-[20px] font-semibold leading-tight">{value}</dd>
    </div>
  );
}

// ───────────── plan limits ─────────────

function Limits() {
  const accounts = useAccounts();
  const [limits, setLimits] = useState<AccountLimits[] | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback((refresh: boolean) => {
    setBusy(true);
    rpc("usage.limits", { refresh })
      .then(setLimits, () => setLimits((l) => l ?? []))
      .finally(() => setBusy(false));
  }, []);
  useEffect(() => load(false), [load]);

  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <h2 className="flex-1 text-[14px] font-semibold">Hạn mức gói</h2>
        <Button size="sm" variant="ghost" loading={busy} onClick={() => load(true)}>
          {!busy && <RefreshCw size={13} />} Cập nhật
        </Button>
      </div>
      {!limits ? (
        <p className="text-[13px] text-muted">Đang hỏi nhà cung cấp…</p>
      ) : limits.length === 0 ? (
        <p className="text-[13px] text-muted">Chưa có tài khoản gói tháng nào. API key không có hạn mức kiểu này.</p>
      ) : (
        <div className="divide-y divide-line border-y border-line">
          {limits.map((l) => {
            const a = accounts.find((x) => x.id === l.accountId);
            return (
              <div key={l.accountId} className="grid gap-x-6 gap-y-2 py-3 sm:grid-cols-[200px_1fr]">
                <div className="flex min-w-0 items-start gap-2.5">
                  {a && <ProviderLogo kind={a.kind} size={26} />}
                  <div className="min-w-0">
                    <div className="truncate text-[13px]">{a?.label ?? "Tài khoản"}</div>
                    {l.plan && <div className="text-[12px] text-muted">Gói {l.plan}</div>}
                  </div>
                </div>
                <div className="space-y-2">
                  {l.windows.map((w) => (
                    <Meter key={w.id} w={w} />
                  ))}
                  {l.error && <p className="line-clamp-2 text-[12.5px] text-err">Không đọc được hạn mức: {l.error}</p>}
                  {!l.error && !l.windows.length && <p className="text-[12.5px] text-muted">Nhà cung cấp không báo hạn mức cho tài khoản này.</p>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function resetText(at?: number): string {
  if (!at) return "";
  const mins = Math.round((at - Date.now()) / 60_000);
  if (mins <= 0) return "vừa làm mới";
  if (mins < 60) return `làm mới sau ${mins} phút`;
  if (mins < 24 * 60) return `làm mới sau ${Math.floor(mins / 60)} giờ ${mins % 60} phút`;
  return `làm mới ${new Date(at).toLocaleString("vi-VN", { weekday: "short", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })}`;
}

function Meter({ w }: { w: LimitWindow }) {
  const p = Math.min(100, Math.max(0, w.usedPercent));
  const color = p >= 90 ? "var(--color-err)" : p >= 75 ? "var(--color-warn)" : "var(--color-chart)";
  return (
    <div>
      <div className="mb-1 flex items-baseline gap-2 text-[12.5px]">
        <span>{w.label}</span>
        <span className="flex-1 text-[12px] text-faint">{resetText(w.resetsAt)}</span>
        <span className="tabular-nums text-muted">
          {p >= 90 ? "Sắp hết, đã" : "Đã"} dùng {Math.round(p)}%
        </span>
      </div>
      <div role="meter" aria-label={w.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p)} className="h-1.5 rounded-full" style={{ background: `color-mix(in srgb, ${color} 22%, transparent)` }}>
        <div className="h-full rounded-full" style={{ width: `${p}%`, background: color }} />
      </div>
    </div>
  );
}

// ───────────── per day ─────────────

function niceMax(n: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(n, 1)));
  return [1, 2, 4, 5, 10].map((m) => m * p).find((v) => v >= n)!;
}

function DayChart({ rows, range }: { rows: UsageRow[]; range: Range }) {
  const [hover, setHover] = useState<number | null>(null);
  const days = useMemo(() => {
    const by = new Map<string, UsageRow[]>();
    for (const r of rows) by.set(r.day, [...(by.get(r.day) ?? []), r]);
    const out: Array<{ day: string; rows: UsageRow[]; sum: Sums }> = [];
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    const first = new Date(`${rows[0]!.day}T12:00:00`);
    const count = range || Math.min(90, Math.round((d.getTime() - first.getTime()) / 86_400_000) + 1);
    d.setDate(d.getDate() - (count - 1));
    for (let i = 0; i < count; i++, d.setDate(d.getDate() + 1)) {
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const list = by.get(day) ?? [];
      out.push({ day, rows: list, sum: list.reduce<Sums>(add, ZERO) });
    }
    return out;
  }, [rows, range]);
  const max = niceMax(Math.max(...days.map((d) => tokens(d.sum))));
  const every = Math.ceil(days.length / 10);
  const h = hover == null ? null : days[hover];

  return (
    <figure className="mb-6">
      <figcaption className="mb-2 text-[12.5px] text-muted">Token mỗi ngày</figcaption>
      <div className="flex gap-2">
        <div className="flex h-36 w-9 flex-col justify-between text-right text-[11px] leading-none tabular-nums text-faint">
          <span>{compact(max)}</span>
          <span>{compact(max / 2)}</span>
          <span>0</span>
        </div>
        <div className="relative min-w-0 flex-1" onMouseLeave={() => setHover(null)}>
          <div className="pointer-events-none absolute inset-x-0 top-[5px] h-[134px]">
            <div className="absolute inset-x-0 top-0 border-t border-line" />
            <div className="absolute inset-x-0 top-1/2 border-t border-line" />
            <div className="absolute inset-x-0 bottom-0 border-t border-faint/60" />
          </div>
          <div className="flex h-[139px] items-stretch pt-[5px]">
            {days.map((d, i) => (
              <button
                key={d.day}
                type="button"
                aria-label={`${dayLabel(d.day)}: ${tokens(d.sum).toLocaleString("en-US")} token, ${money(d.sum.costUsd)}`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                className={cn("relative flex min-w-0 flex-1 items-end justify-center px-px", hover === i && "bg-hover/60")}
              >
                <span
                  className="block w-full max-w-6 rounded-t"
                  style={{ height: `${(tokens(d.sum) / max) * 100}%`, minHeight: tokens(d.sum) ? 2 : 0, background: "var(--color-chart)" }}
                />
              </button>
            ))}
          </div>
          <div className="mt-1 flex text-[11px] tabular-nums text-faint">
            {days.map((d, i) => (
              <span key={d.day} className="min-w-0 flex-1 whitespace-nowrap text-center">
                {(days.length - 1 - i) % every === 0 ? dayLabel(d.day) : ""}
              </span>
            ))}
          </div>
          {h && hover != null && (
            <div
              className="pointer-events-none absolute top-0 z-10 w-56 rounded-md border border-line bg-panel px-2.5 py-2 text-[12px] shadow-lg"
              style={hover < days.length / 2 ? { left: `calc(${((hover + 1) / days.length) * 100}% + 6px)` } : { right: `calc(${((days.length - hover) / days.length) * 100}% + 6px)` }}
            >
              <div className="mb-1 flex justify-between font-medium">
                <span>{dayLabel(h.day)}</span>
                <span className="tabular-nums">{compact(tokens(h.sum))}</span>
              </div>
              {groupBy(h.rows, (r) => r.model)
                .slice(0, 5)
                .map((g) => (
                  <div key={g.key} className="flex justify-between gap-3 text-muted">
                    <span className="truncate">{g.key || "không rõ model"}</span>
                    <span className="tabular-nums">{compact(tokens(g))}</span>
                  </div>
                ))}
              {h.sum.costUsd != null && <div className="mt-1 text-muted">Quy đổi {money(h.sum.costUsd)}</div>}
              {!h.rows.length && <div className="text-muted">Không chạy gì</div>}
            </div>
          )}
        </div>
      </div>
    </figure>
  );
}

// ───────────── tables ─────────────

type By = "model" | "account" | "agent" | "chat" | "day";
const TABS: Array<[By, string]> = [
  ["model", "Model"],
  ["account", "Tài khoản"],
  ["agent", "Agent"],
  ["chat", "Chat"],
  ["day", "Ngày"],
];

interface Line extends Sums {
  key: string;
  name: ReactNode;
}

function Tables({ rows, threads, total }: { rows: UsageRow[]; threads: UsageThreadRow[]; total: Sums }) {
  const [by, setBy] = useState<By>("model");
  const accounts = useAccounts();
  const lines = useMemo<Line[]>(() => {
    const named = (g: Group, icon: ReactNode, text: string) => ({
      ...g,
      name: (
        <span className="flex min-w-0 items-center gap-2">
          {icon}
          <span className="truncate">{text}</span>
        </span>
      ),
    });
    switch (by) {
      case "model":
        return groupBy(rows, (r) => r.model).map((g) => named(g, <ModelIcon model={g.key} size={14} />, g.key || "không rõ model"));
      case "account":
        return groupBy(rows, (r) => r.accountId ?? r.accountLabel).map((g) =>
          named(g, g.first.kind && <ProviderLogo kind={g.first.kind} baseUrl={accounts.find((a) => a.id === g.first.accountId)?.baseUrl} size={18} />, g.first.accountLabel || "Tài khoản đã xoá"),
        );
      case "agent":
        return groupBy(rows, (r) => r.agentId).map((g) => named(g, <AgentAvatar avatar={`ai:${g.first.model}`} size={18} />, g.first.agentName || "Agent đã xoá"));
      case "day":
        return groupBy(rows, (r) => r.day)
          .sort((a, b) => b.key.localeCompare(a.key))
          .map((g) => ({ ...g, name: <span className="tabular-nums">{dayLabel(g.key)}</span> }));
      case "chat":
        return threads.map((t) => ({
          ...t,
          key: t.threadId,
          name: t.exists ? (
            <button
              type="button"
              className="block max-w-full truncate text-accent-2 hover:underline"
              onClick={() => {
                openThread(t.threadId);
                useApp.getState().setView("chat");
              }}
            >
              {t.title || "Untitled chat"}
            </button>
          ) : (
            <span className="text-muted">{t.title || "Chat"} (đã xoá)</span>
          ),
        }));
    }
  }, [by, rows, threads, accounts]);

  return (
    <div>
      <div role="tablist" className="flex border-b border-line">
        {TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={by === id} onClick={() => setBy(id)} className={cn("-mb-px border-b px-3 py-1.5 text-[13px]", by === id ? "border-clay text-fg" : "border-transparent text-muted hover:text-fg")}>
            {label}
          </button>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] table-fixed text-[13px]">
          <thead>
            <tr className="text-left text-[12px] text-muted">
              <th className="w-[34%] py-2 font-normal">{TABS.find((t) => t[0] === by)![1]}</th>
              {["Lượt", "Input", "Cache", "Output", "Giá", "Tỷ lệ"].map((h) => (
                <th key={h} className="py-2 text-right font-normal">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.key} className="border-t border-line hover:bg-hover/40">
                <td className="truncate py-1.5 pr-3">{l.name}</td>
                <Num>{l.runs}</Num>
                <Num title={l.inputTokens}>{compact(l.inputTokens)}</Num>
                <Num title={l.cachedTokens}>{l.cachedTokens ? compact(l.cachedTokens) : "–"}</Num>
                <Num title={l.outputTokens}>{compact(l.outputTokens)}</Num>
                <Num>{money(l.costUsd)}</Num>
                <Num>{tokens(total) ? `${Math.round((tokens(l) / tokens(total)) * 100)}%` : "–"}</Num>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Num({ children, title }: { children: ReactNode; title?: number }) {
  return (
    <td title={title?.toLocaleString("en-US")} className="py-1.5 text-right tabular-nums">
      {children}
    </td>
  );
}
