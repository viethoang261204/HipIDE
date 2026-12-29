/** The Outline and Timeline blocks under the file tree. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, Braces, CaseSensitive, ChevronRight, CircleDot, FileClock, GitCommitHorizontal, ListCollapse, Parentheses, RefreshCw, Shapes, Sparkles, Tag, Variable } from "lucide-react";
import type { ID, TimelineEntry } from "@hipide/shared";
import { rpc, useEvent } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { Spinner, cn } from "@/components/ui";
import { SideSection } from "@/app/SideSection";
import { monaco } from "./monaco";
import { symbolsAt, useOutline } from "./outline";
import { useEditor, useProjectTabs } from "./store";
import { basename } from "./fileIcons";

type Sym = monaco.languages.DocumentSymbol;
const K = monaco.languages.SymbolKind;

export function SymbolIcon({ kind, size = 14 }: { kind: monaco.languages.SymbolKind; size?: number }) {
  const [Icon, tone] =
    kind === K.Class || kind === K.Struct || kind === K.Enum || kind === K.Object
      ? [Shapes, "text-warn"]
      : kind === K.Function || kind === K.Method || kind === K.Constructor
        ? [Box, "text-clay"]
        : kind === K.Interface
          ? [CircleDot, "text-accent-2"]
          : kind === K.Namespace || kind === K.Module || kind === K.Package
            ? [Braces, "text-muted"]
            : kind === K.String
              ? [CaseSensitive, "text-muted"]
              : kind === K.Property || kind === K.Field || kind === K.Key
                ? [Tag, "text-muted"]
                : kind === K.Event
                  ? [Parentheses, "text-muted"]
                  : [Variable, "text-accent-2"];
  return <Icon size={size} className={cn("shrink-0", tone)} />;
}

export function goToSymbol(projectId: ID, path: string, s: Sym) {
  useApp.getState().setView("editor");
  useEditor.getState().open(projectId, path, { kind: "file", line: s.selectionRange.startLineNumber, col: s.selectionRange.startColumn });
}

const Note = ({ children }: { children: ReactNode }) => <div className="px-5 py-1.5 text-[12px] text-faint">{children}</div>;

export function OutlineSection({ projectId, grow }: { projectId: ID; grow: boolean }) {
  const { path, symbols, loading } = useOutline();
  const line = useEditor((s) => s.cursor?.line ?? 0);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => setClosed(new Set()), [path]);

  const rows = useMemo(() => {
    const out: Array<{ s: Sym; depth: number; id: string }> = [];
    const walk = (list: Sym[], depth: number, parent: string) =>
      list.forEach((s, i) => {
        const id = `${parent}/${i}:${s.name}`;
        out.push({ s, depth, id });
        if (s.children?.length && !closed.has(id)) walk(s.children, depth + 1, id);
      });
    walk(symbols, 0, "");
    return out;
  }, [symbols, closed]);
  const chain = symbolsAt(symbols, line);
  const current = rows.findLast((r) => chain.includes(r.s))?.s;
  useEffect(() => {
    box.current?.querySelector("[data-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const collapse = () => setClosed(new Set(rows.filter((r) => r.s.children?.length).map((r) => r.id)));
  return (
    <SideSection
      id="outline"
      title="Outline"
      defaultFolded
      grow={grow}
      resizable
      extra={
        <button title="Collapse all" aria-label="Collapse all symbols" onClick={collapse} className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg">
          <ListCollapse size={14} />
        </button>
      }
    >
      <div ref={box} className="min-h-0 flex-1 overflow-auto pb-1">
        {loading ? (
          <div className="flex justify-center py-3 text-muted">
            <Spinner />
          </div>
        ) : !path ? (
          <Note>Mở một file để xem cấu trúc của nó.</Note>
        ) : rows.length === 0 ? (
          <Note>Không có mục nào trong {basename(path)}.</Note>
        ) : (
          rows.slice(0, 2000).map(({ s, depth, id }) => (
            <div
              key={id}
              role="button"
              tabIndex={0}
              data-current={s === current}
              title={`${s.name} · dòng ${s.selectionRange.startLineNumber}`}
              onClick={() => goToSymbol(projectId, path, s)}
              onKeyDown={(e) => e.key === "Enter" && goToSymbol(projectId, path, s)}
              className={cn("flex h-[22px] cursor-pointer items-center gap-1 pr-2 text-[12.5px]", s === current ? "bg-hover text-fg" : "text-fg/85 hover:bg-hover")}
              style={{ paddingLeft: 6 + depth * 12 }}
            >
              <button
                aria-label={closed.has(id) ? "Expand" : "Collapse"}
                className={cn("flex w-4 shrink-0 justify-center text-faint", !s.children?.length && "invisible")}
                onClick={(e) => {
                  e.stopPropagation();
                  setClosed((c) => {
                    const n = new Set(c);
                    if (!n.delete(id)) n.add(id);
                    return n;
                  });
                }}
              >
                <ChevronRight size={13} className={cn(!closed.has(id) && "rotate-90")} />
              </button>
              <SymbolIcon kind={s.kind} />
              <span className="truncate">{s.name}</span>
              {s.detail && <span className="truncate text-[11px] text-faint">{s.detail}</span>}
            </div>
          ))
        )}
      </div>
    </SideSection>
  );
}

const SAVED: Record<Exclude<TimelineEntry["source"], "git">, string> = { save: "Đã lưu file", agent: "Agent sửa file", disk: "Bản có sẵn trên đĩa" };
const entryLabel = (e: TimelineEntry) => (e.source === "git" ? (e.label ?? "") : SAVED[e.source]);

function ago(t: number): string {
  const m = Math.floor((Date.now() - t) / 60_000);
  if (m < 1) return "vừa xong";
  if (m < 60) return `${m} phút`;
  if (m < 1440) return `${Math.floor(m / 60)} giờ`;
  if (m < 43_200) return `${Math.floor(m / 1440)} ngày`;
  return m < 525_600 ? `${Math.floor(m / 43_200)} tháng` : `${Math.floor(m / 525_600)} năm`;
}

export function TimelineSection({ projectId, grow }: { projectId: ID; grow: boolean }) {
  const { tabs, active } = useProjectTabs(projectId);
  const tab = tabs.find((t) => t.key === active);
  const path = tab?.path ?? null;
  const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const load = async () => {
    const mine = ++seq.current;
    if (!path) return setEntries(null);
    const list = await rpc("timeline.list", { projectId, path }).catch(() => []);
    if (mine === seq.current) setEntries(list);
  };
  useEffect(() => {
    setEntries(null);
    void load();
    return () => {
      seq.current++;
      clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path]);
  const soon = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), 300);
  };
  useEvent("fs.changed", (d) => d.projectId === projectId && !!path && d.paths.includes(path) && soon());
  useEvent("git.changed", (d) => d.projectId === projectId && soon());

  return (
    <SideSection
      id="timeline"
      title="Timeline"
      defaultFolded
      grow={grow}
      resizable
      extra={
        <button title="Refresh" aria-label="Refresh timeline" onClick={() => void load()} className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg">
          <RefreshCw size={13} />
        </button>
      }
    >
      <div className="min-h-0 flex-1 overflow-auto pb-1">
        {!path ? (
          <Note>Mở một file để xem lịch sử của nó.</Note>
        ) : !entries ? (
          <div className="flex justify-center py-3 text-muted">
            <Spinner />
          </div>
        ) : entries.length === 0 ? (
          <Note>{basename(path)} chưa được commit hay lưu lần nào trong HipIDE.</Note>
        ) : (
          entries.map((e) => (
            <button
              key={e.id}
              title={[entryLabel(e), e.author, new Date(e.time).toLocaleString()].filter(Boolean).join("\n")}
              onClick={() => {
                useApp.getState().setView("editor");
                useEditor.getState().open(projectId, path, { kind: "version", preview: true, version: { id: e.id, label: `${entryLabel(e)} · ${new Date(e.time).toLocaleString()}` } });
              }}
              className={cn("flex h-[22px] w-full items-center gap-1.5 pl-5 pr-2 text-left text-[12.5px] hover:bg-hover", tab?.version?.id === e.id && "bg-hover")}
            >
              {e.source === "git" ? (
                <GitCommitHorizontal size={14} className="shrink-0 text-muted" />
              ) : e.source === "agent" ? (
                <Sparkles size={13} className="shrink-0 text-clay" />
              ) : (
                <FileClock size={13} className="shrink-0 text-muted" />
              )}
              <span className="min-w-0 flex-1 truncate">
                {entryLabel(e)}
                {e.author && <span className="ml-1.5 text-[11px] text-faint">{e.author}</span>}
              </span>
              <span className="shrink-0 text-[11px] text-faint">{ago(e.time)}</span>
            </button>
          ))
        )}
      </div>
    </SideSection>
  );
}
