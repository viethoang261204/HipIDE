/** "Account & usage" at the top of the side bar: one account, its plan limits or what it used today. */
import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { AccountLimits, ID, LimitWindow, ProviderAccount, UsageRow } from "@hipide/shared";
import { onEvent, onReconnect, rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { useAccounts } from "@/stores/data";
import { formatCost, formatTokens } from "@/lib/format";
import { ProviderLogo } from "@/components/AiIcon";
import { cn } from "@/components/ui";
import { MenuItem, Popover } from "./bits";
import { SideSection } from "./SideSection";
import { useShell } from "./shellStore";

const REFRESH_MS = 5 * 60_000;

function useUsage() {
  const accounts = useAccounts();
  const [limits, setLimits] = useState<AccountLimits[] | null>(null);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const key = accounts.map((a) => `${a.id}:${a.status}`).join();
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      rpc("usage.limits", {}).then(
        (l) => live && setLimits(l),
        () => live && setLimits((l) => l ?? []),
      );
      rpc("usage.summary", { days: 7 }).then(
        (r) => live && setRows(r.rows),
        () => undefined,
      );
    };
    load();
    const every = setInterval(load, REFRESH_MS);
    const offs = [
      onReconnect(load),
      onEvent("run.updated", (r) => {
        if (!r.endedAt) return;
        clearTimeout(timer);
        timer = setTimeout(load, 1000);
      }),
    ];
    return () => {
      live = false;
      clearInterval(every);
      clearTimeout(timer);
      for (const off of offs) off();
    };
  }, [key]);
  return { accounts, limits, rows };
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function AccountUsage() {
  const { accounts, limits, rows } = useUsage();
  const pinned = useShell((s) => s.sideAccount);
  const account =
    accounts.find((a) => a.id === pinned) ??
    accounts.find((a) => limits?.find((l) => l.accountId === a.id)?.windows.length) ??
    accounts.find((a) => a.status === "connected") ??
    accounts[0];
  const limit = limits?.find((l) => l.accountId === account?.id);
  const mine = rows.filter((r) => r.accountId === account?.id);

  return (
    <SideSection
      id="usage"
      title="Account & usage"
      extra={
        <button className="shrink-0 text-[11.5px] text-muted underline underline-offset-2 hover:text-fg" onClick={() => useApp.getState().openSettings("usage")}>
          View details
        </button>
      }
    >
      <div className="space-y-2.5 px-4 pb-3 pt-1">
        {!account ? (
          <button className="text-[12.5px] text-accent-2 hover:underline" onClick={() => useApp.getState().openSettings("accounts")}>
            Thêm tài khoản AI
          </button>
        ) : (
          <>
            <AccountPicker accounts={accounts} current={account} onPick={(id) => useShell.setState({ sideAccount: id })} />
            {account.email && account.email !== account.label && (
              <Line label="Email">
                <span className="truncate" title={account.email}>
                  {account.email}
                </span>
              </Line>
            )}
            {limit?.plan && <Line label="Plan">{limit.plan}</Line>}
            {limit?.windows.map((w) => (
              <Meter key={w.id} w={w} />
            ))}
            {limit?.error && (
              <p className="line-clamp-2 text-[12px] text-err" title={limit.error}>
                Không đọc được hạn mức: {limit.error}
              </p>
            )}
            {!limit?.windows.length && (
              <>
                <Used label="Today" rows={mine.filter((r) => r.day === today())} />
                <Used label="Last 7 days" rows={mine} />
              </>
            )}
          </>
        )}
      </div>
    </SideSection>
  );
}

function AccountPicker({ accounts, current, onPick }: { accounts: ProviderAccount[]; current: ProviderAccount; onPick: (id: ID) => void }) {
  const face = (a: ProviderAccount) => (
    <>
      <ProviderLogo kind={a.kind} baseUrl={a.baseUrl} size={18} />
      <span className="min-w-0 flex-1 truncate text-[12.5px]" title={a.label}>
        {a.label}
      </span>
      {a.status === "error" && (
        <span className="shrink-0 text-[11px] text-err" title={a.statusMessage}>
          lỗi
        </span>
      )}
    </>
  );
  if (accounts.length < 2) return <div className="flex items-center gap-2">{face(current)}</div>;
  return (
    <Popover
      className="w-full min-w-0"
      trigger={({ open, toggle }) => (
        <button aria-label={`Tài khoản: ${current.label}`} aria-expanded={open} onClick={toggle} className={cn("-mx-1.5 flex h-7 w-[calc(100%+12px)] items-center gap-2 rounded-md px-1.5 text-left hover:bg-hover", open && "bg-hover")}>
          {face(current)}
          <ChevronDown size={13} className="shrink-0 text-faint" />
        </button>
      )}
    >
      {(close) =>
        accounts.map((a) => (
          <MenuItem
            key={a.id}
            icon={<ProviderLogo kind={a.kind} baseUrl={a.baseUrl} size={18} />}
            hint={a.id === current.id ? <Check size={13} className="text-clay" /> : a.status === "error" ? <span className="text-err">lỗi</span> : undefined}
            onClick={() => {
              onPick(a.id);
              close();
            }}
          >
            {a.label}
          </MenuItem>
        ))
      }
    </Popover>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 text-[12.5px]">
      <span className="shrink-0 text-muted">{label}</span>
      <span className="flex min-w-0 tabular-nums">{children}</span>
    </div>
  );
}

function Used({ label, rows }: { label: string; rows: UsageRow[] }) {
  const tokens = rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0);
  const cost = rows.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  return (
    <Line label={label}>
      {formatTokens(tokens)} token{cost > 0 && ` · ${formatCost(cost)}`}
    </Line>
  );
}

function resets(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (at <= Date.now()) return "Vừa làm mới";
  return d.toDateString() === new Date().toDateString() ? `Resets at ${time}` : `Resets ${d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} at ${time}`;
}

function Meter({ w }: { w: LimitWindow }) {
  const p = Math.round(Math.min(100, Math.max(0, w.usedPercent)));
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-[12.5px]">
        <span>{w.label}</span>
        <span className="tabular-nums">{p}%</span>
      </div>
      <div role="meter" aria-label={w.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={p} className="h-1.5 overflow-hidden rounded-full bg-hover">
        <div className={cn("h-full rounded-full", p >= 90 ? "bg-err" : p >= 75 ? "bg-warn" : "bg-muted")} style={{ width: `${p}%` }} />
      </div>
      {w.resetsAt && <div className="mt-1 text-[11.5px] text-faint">{resets(w.resetsAt)}</div>}
    </div>
  );
}
