/** Side bar: built-in extensions to switch on or off, installed ones, and the Open VSX registry. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Blocks, Check, ChevronDown, Download, GitCommitHorizontal, PenLine, Radio, Save, Search, Sparkles, TriangleAlert, X, Zap, type LucideIcon } from "lucide-react";
import type { ExtensionInfo, MarketExtension } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore, useProject, useSettings } from "@/stores/data";
import { Spinner, cn, toast } from "@/components/ui";
import { BUILTINS, failed, goLive, setExtEnabled, stopLive, useExt, useExtEnabled, useLiveServer, type Builtin, type BuiltinId } from "./store";
import { pickTheme, uninstall } from "./themes";

const ICON: Record<BuiltinId, LucideIcon> = {
  "live-server": Radio,
  prettier: Sparkles,
  emmet: Zap,
  "error-lens": TriangleAlert,
  "git-blame": GitCommitHorizontal,
  "markdown-preview": PenLine,
  "auto-save": Save,
};

const CATEGORIES = ["Themes", "Snippets"] as const;

export function ExtensionsPanel() {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const installed = useExt((s) => s.installed);
  const match = (text: string) => !q || q.split(/\s+/).every((w) => text.toLowerCase().includes(w));
  const builtins = BUILTINS.filter((b) => match(`${b.name} ${b.description} ${b.keywords}`));
  const mine = installed.filter((e) => match(`${e.name} ${e.id} ${e.description}`));

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="relative mx-2 mb-2 shrink-0">
        <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setQuery("")}
          aria-label="Tìm extension"
          placeholder="Tìm extension…"
          className="h-7 w-full rounded-md border border-line bg-elev pl-7 pr-7 text-[12px] text-fg outline-none placeholder:text-faint focus:border-accent-2"
        />
        {query && (
          <button aria-label="Xoá" className="absolute right-2 top-1/2 -translate-y-1/2 text-faint hover:text-fg" onClick={() => setQuery("")}>
            <X size={12} />
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {builtins.length > 0 && (
          <Section title="Có sẵn" count={builtins.length}>
            {builtins.map((b) => (
              <BuiltinRow key={b.id} ext={b} />
            ))}
          </Section>
        )}
        {mine.length > 0 && (
          <Section title="Đã cài" count={mine.length}>
            {mine.map((e) => (
              <InstalledRow key={e.id} ext={e} />
            ))}
          </Section>
        )}
        <Market query={query.trim()} installed={installed} />
      </div>
    </div>
  );
}

function Section({ title, count, extra, children }: { title: string; count?: number; extra?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="border-t border-line">
      <div className="flex h-7 items-center pr-2">
        <button aria-expanded={open} onClick={() => setOpen(!open)} className="flex h-full min-w-0 flex-1 items-center gap-1 px-2 text-left text-[11.5px] font-semibold text-muted hover:text-fg">
          <ChevronDown size={14} className={cn("shrink-0", !open && "-rotate-90")} />
          <span className="truncate">{title}</span>
          {count != null && <span className="font-normal text-faint">{count}</span>}
        </button>
        {open && extra}
      </div>
      {open && <div className="pb-2">{children}</div>}
    </section>
  );
}

function Row({ icon, name, sub, description, action, children }: { icon: ReactNode; name: string; sub?: ReactNode; description: string; action: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex gap-2.5 px-3 py-2 hover:bg-hover/50">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-md bg-elev text-muted">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-5 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={name}>
            {name}
          </span>
          {action}
        </div>
        <p className="line-clamp-2 text-[12px] leading-[17px] text-muted" title={description}>
          {description}
        </p>
        {sub && <div className="mt-0.5 flex items-center gap-2 text-[11px] text-faint">{sub}</div>}
        {children}
      </div>
    </div>
  );
}

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={on ? "Đang bật" : "Đang tắt"}
      onClick={() => onChange(!on)}
      className={cn("relative h-4 w-7 shrink-0 rounded-full border", on ? "border-accent bg-accent" : "border-faint bg-transparent")}
    >
      <span className={cn("absolute top-1/2 h-2.5 w-2.5 -translate-y-1/2 rounded-full", on ? "right-0.5 bg-on-accent" : "left-0.5 bg-faint")} />
    </button>
  );
}

const small = "h-5 shrink-0 rounded px-2 text-[11.5px] leading-5";

function BuiltinRow({ ext }: { ext: Builtin }) {
  const on = useExtEnabled(ext.id);
  const Icon = ICON[ext.id];
  return (
    <Row icon={<Icon size={17} strokeWidth={1.6} />} name={ext.name} description={ext.description} action={<Switch on={on} label={ext.name} onChange={(v) => setExtEnabled(ext.id, v)} />}>
      {on && ext.id === "live-server" && <LiveControls />}
      {on && ext.id === "prettier" && <FormatOnSave />}
    </Row>
  );
}

function LiveControls() {
  const projectId = useApp((s) => s.projectId);
  const project = useProject(projectId);
  const live = useLiveServer(projectId);
  if (!projectId) return null;
  return (
    <div className="mt-1.5 flex min-w-0 items-center gap-2 text-[12px]">
      {live ? (
        <>
          <button className="min-w-0 truncate text-accent-2 hover:underline" onClick={() => void goLive(projectId)}>
            127.0.0.1:{live.port}
          </button>
          <button className={cn(small, "bg-elev text-fg hover:bg-hover")} onClick={() => void stopLive(projectId)}>
            Tắt
          </button>
        </>
      ) : (
        <button className={cn(small, "min-w-0 max-w-full shrink truncate bg-accent text-on-accent hover:bg-accent/85")} onClick={() => void goLive(projectId)}>
          Mở {project?.name}
        </button>
      )}
    </div>
  );
}

function FormatOnSave() {
  const on = !!useSettings()?.formatOnSave;
  return (
    <label className="mt-1.5 flex w-fit cursor-pointer items-center gap-1.5 text-[12px] text-muted hover:text-fg">
      <input
        type="checkbox"
        className="accent-accent"
        checked={on}
        onChange={(e) => void dataStore.updateSettings({ formatOnSave: e.target.checked }).catch(failed("Không lưu được cài đặt"))}
      />
      Format khi lưu
    </label>
  );
}

function RemoteIcon({ src }: { src?: string }) {
  const [bad, setBad] = useState(false);
  if (!src || bad) return <Blocks size={17} strokeWidth={1.6} />;
  return <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-contain" onError={() => setBad(true)} />;
}

function InstalledRow({ ext }: { ext: ExtensionInfo }) {
  const current = useSettings()?.colorTheme;
  return (
    <Row
      icon={<RemoteIcon src={ext.icon} />}
      name={ext.name}
      description={ext.description}
      sub={
        <>
          <span className="truncate">{ext.publisher}</span>
          {ext.snippets > 0 && <span className="shrink-0">{ext.snippets} snippet</span>}
        </>
      }
      action={
        <button className={cn(small, "text-muted hover:bg-hover hover:text-err")} onClick={() => void uninstall(ext.id)}>
          Gỡ
        </button>
      }
    >
      {ext.themes.length > 0 && (
        <div className="-mx-1.5 mt-1 max-h-44 overflow-y-auto">
          {ext.themes.map((t) => {
            const on = current?.ext === ext.id && current.label === t.label;
            return (
              <button
                key={t.label}
                aria-pressed={on}
                title={on ? "Bấm để về theme của HipIDE" : "Dùng theme này"}
                onClick={() => pickTheme(on ? null : { ext: ext.id, label: t.label })}
                className={cn("flex h-6 w-full items-center gap-1.5 rounded px-1.5 text-left text-[12px] hover:bg-hover", on ? "text-fg" : "text-muted")}
              >
                <Check size={12} className={cn("shrink-0 text-clay", !on && "invisible")} />
                <span className="min-w-0 flex-1 truncate">{t.label}</span>
                {t.type === "light" && <span className="text-[11px] text-faint">sáng</span>}
              </button>
            );
          })}
        </div>
      )}
    </Row>
  );
}

// ───────────── Open VSX ─────────────

const PAGE = 30;

function Market({ query, installed }: { query: string; installed: ExtensionInfo[] }) {
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>("Themes");
  const [found, setFound] = useState<{ items: MarketExtension[]; total: number; next: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [again, setAgain] = useState(0);
  const seq = useRef(0);

  const fetchPage = (offset: number) => {
    const mine = ++seq.current;
    setBusy(true);
    rpc("ext.search", { query, category, offset })
      .then(
        (r) => {
          if (mine !== seq.current) return;
          setFound((s) => ({ items: offset && s ? [...s.items, ...r.items.filter((x) => !s.items.some((y) => y.id === x.id))] : r.items, total: r.total, next: offset + PAGE }));
        },
        (e) => mine === seq.current && setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => mine === seq.current && setBusy(false));
  };
  useEffect(() => {
    setFound(null);
    setError(null);
    const t = setTimeout(() => fetchPage(0), query ? 300 : 0);
    return () => {
      clearTimeout(t);
      seq.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, category, again]);

  const items = found?.items.filter((m) => !installed.some((e) => e.id === m.id)) ?? [];
  return (
    <Section
      title="Kho Open VSX"
      extra={
        <div role="group" aria-label="Loại" className="flex gap-0.5">
          {CATEGORIES.map((c) => (
            <button key={c} aria-pressed={category === c} onClick={() => setCategory(c)} className={cn("h-5 rounded px-1.5 text-[11.5px]", category === c ? "bg-hover text-fg" : "text-muted hover:text-fg")}>
              {c === "Themes" ? "Theme" : "Snippet"}
            </button>
          ))}
        </div>
      }
    >
      <p className="px-3 pb-1 text-[11.5px] leading-[16px] text-faint">Cài được theme màu và snippet. Extension phải chạy code thì cần lõi VS Code nên chưa dùng được.</p>
      {error ? (
        <div className="px-3 py-2 text-[12px] text-err">
          {error}{" "}
          <button className="text-accent-2 hover:underline" onClick={() => setAgain((n) => n + 1)}>
            Thử lại
          </button>
        </div>
      ) : !found ? (
        <div className="flex justify-center py-4 text-muted">
          <Spinner />
        </div>
      ) : (
        <>
          {items.map((m) => (
            <MarketRow key={m.id} ext={m} />
          ))}
          {!items.length && <p className="px-3 py-2 text-[12px] text-muted">Không có {category === "Themes" ? "theme" : "snippet"} nào khớp.</p>}
          {found.next < found.total && (
            <button disabled={busy} onClick={() => fetchPage(found.next)} className="mx-3 mt-1 h-6 rounded px-2 text-[12px] text-accent-2 hover:bg-hover disabled:opacity-50">
              {busy ? "Đang tải…" : "Xem thêm"}
            </button>
          )}
        </>
      )}
    </Section>
  );
}

const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

function MarketRow({ ext }: { ext: MarketExtension }) {
  const [busy, setBusy] = useState(false);
  const install = async () => {
    setBusy(true);
    try {
      const e = await rpc("ext.install", { id: ext.id });
      const first = e.themes[0];
      if (first) pickTheme({ ext: e.id, label: first.label });
      toast.success(`Đã cài ${e.name}`, { description: first ? `Đang dùng theme ${first.label}` : `${e.snippets} snippet, gõ tên tắt trong editor để dùng` });
    } catch (e) {
      failed(`Không cài được ${ext.name}`)(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      icon={<RemoteIcon src={ext.icon} />}
      name={ext.name}
      description={ext.description}
      sub={
        <>
          <span className="truncate">{ext.publisher}</span>
          <span className="flex shrink-0 items-center gap-0.5">
            <Download size={11} /> {compact(ext.downloads)}
          </span>
        </>
      }
      action={
        <button disabled={busy} className={cn(small, "bg-accent text-on-accent hover:bg-accent/85 disabled:opacity-60")} onClick={() => void install()}>
          {busy ? "Đang cài…" : "Cài"}
        </button>
      }
    />
  );
}
