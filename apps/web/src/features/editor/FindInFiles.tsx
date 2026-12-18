import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ListCollapse, Regex, Search, X } from "lucide-react";
import type { ID, SearchHit } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { cn, Spinner } from "@/components/ui";
import { useEditor } from "./store";
import { FileIcon, basename, dirname } from "./fileIcons";
import { errMsg } from "./buffers";

const LIMIT = 500;

function matchRange(preview: string, query: string, regex: boolean): [number, number] | null {
  if (!query) return null;
  try {
    const smart = /[A-Z]/.test(query) ? "" : "i";
    const re = regex ? new RegExp(query, smart) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), smart);
    const m = re.exec(preview);
    if (!m || !m[0]) return null;
    return [m.index, m.index + m[0].length];
  } catch {
    return null;
  }
}

function Preview({ text, query, regex }: { text: string; query: string; regex: boolean }) {
  const trimmed = text.replace(/^\s+/, "");
  const r = matchRange(trimmed, query, regex);
  if (!r) return <span className="truncate">{trimmed}</span>;
  // keep the match visible on narrow panels
  const start = r[0] > 40 ? r[0] - 30 : 0;
  return (
    <span className="truncate">
      {start > 0 && "…"}
      {trimmed.slice(start, r[0])}
      <span className="rounded-sm bg-warn/30 text-fg">{trimmed.slice(r[0], r[1])}</span>
      {trimmed.slice(r[1])}
    </span>
  );
}

/** Ctrl+Shift+F side panel: project-wide text search, results grouped by file. */
export function FindInFiles({ projectId }: { projectId: ID }) {
  const focusNonce = useEditor((s) => s.searchFocusNonce);
  const setOpen = useEditor((s) => s.setSearchOpen);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [glob, setGlob] = useState("");
  const [showGlob, setShowGlob] = useState(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => clearTimeout(t);
  }, [focusNonce]);

  useEffect(() => {
    const q = query;
    if (!q.trim()) {
      setHits([]);
      setError(null);
      setLoading(false);
      return;
    }
    const my = ++seq.current;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await rpc("fs.search", { projectId, query: q, regex, glob: glob.trim() || undefined, limit: LIMIT });
        if (my !== seq.current) return;
        setHits(r);
        setError(null);
        setCollapsed(new Set());
      } catch (e) {
        if (my !== seq.current) return;
        setHits([]);
        setError(errMsg(e));
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [query, regex, glob, projectId]);

  const groups = useMemo(() => {
    const m = new Map<string, SearchHit[]>();
    for (const h of hits) {
      let arr = m.get(h.path);
      if (!arr) m.set(h.path, (arr = []));
      arr.push(h);
    }
    return [...m.entries()];
  }, [hits]);

  const openHit = (h: SearchHit, pin: boolean) => {
    const key = `${h.path}:${h.line}:${h.col}`;
    setSelected(key);
    const endCol = regex ? undefined : h.col + query.length;
    useEditor.getState().open(projectId, h.path, { kind: "file", preview: !pin, line: h.line, col: Math.max(1, h.col), endCol });
  };

  const toggle = (p: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });

  return (
    <div className="flex h-full min-w-0 flex-col border-r border-line bg-panel">
      <div className="flex h-9 shrink-0 items-center gap-1 px-3 text-[11px] font-medium text-muted">
        <span className="flex-1">Search</span>
        <button
          title="Collapse all"
          className="rounded p-1 hover:bg-hover hover:text-fg"
          onClick={() => setCollapsed(new Set(groups.map(([p]) => p)))}
        >
          <ListCollapse size={13} />
        </button>
        <button title="Close (Esc)" className="rounded p-1 hover:bg-hover hover:text-fg" onClick={() => setOpen(false)}>
          <X size={13} />
        </button>
      </div>
      <div className="space-y-1.5 px-2 pb-2">
        <div className="flex items-center rounded-md bg-elev focus-within:border-accent">
          <Search size={13} className="ml-2 shrink-0 text-faint" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setOpen(false);
              } else if (e.key === "Enter" && hits[0]) {
                e.preventDefault();
                openHit(hits[0], false);
              }
            }}
            placeholder="Search in files"
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent px-2 text-[12.5px] text-fg outline-none placeholder:text-faint"
          />
          <button
            title="Use regular expression"
            onClick={() => setRegex((v) => !v)}
            className={cn("mr-1 rounded p-0.5", regex ? "bg-accent/25 text-accent" : "text-faint hover:text-fg")}
          >
            <Regex size={13} />
          </button>
          <button
            title="Files to include / exclude"
            onClick={() => setShowGlob((v) => !v)}
            className={cn("mr-1 rounded px-1 text-[11px] font-semibold", showGlob || glob ? "text-accent" : "text-faint hover:text-fg")}
          >
            …
          </button>
        </div>
        {showGlob && (
          <input
            value={glob}
            onChange={(e) => setGlob(e.target.value)}
            placeholder="files: e.g. src/**/*.ts, !**/*.test.ts"
            spellCheck={false}
            className="h-7 w-full rounded-md border border-line bg-elev px-2 text-[12px] text-fg outline-none placeholder:text-faint focus:border-accent"
          />
        )}
        <div className="flex h-4 items-center gap-1.5 px-0.5 text-[11px] text-muted">
          {loading && <Spinner className="h-3 w-3" />}
          {error ? (
            <span className="truncate text-err" title={error}>
              {error}
            </span>
          ) : query.trim() && !loading ? (
            hits.length ? (
              <span>
                {hits.length >= LIMIT ? `${LIMIT}+` : hits.length} results in {groups.length} files
                {hits.length >= LIMIT && " – refine your search"}
              </span>
            ) : (
              <span>No results</span>
            )
          ) : null}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto pb-2 text-[12.5px]">
        {groups.map(([path, list]) => {
          const isCollapsed = collapsed.has(path);
          return (
            <div key={path}>
              <button onClick={() => toggle(path)} className="group flex w-full items-center gap-1 px-2 py-0.5 text-left hover:bg-hover" title={path}>
                {isCollapsed ? <ChevronRight size={13} className="shrink-0 text-faint" /> : <ChevronDown size={13} className="shrink-0 text-faint" />}
                <FileIcon name={basename(path)} size={13} />
                <span className="shrink-0 text-fg">{basename(path)}</span>
                <span className="truncate text-[11px] text-faint">{dirname(path)}</span>
                <span className="ml-auto shrink-0 rounded-full bg-elev px-1.5 text-[10px] text-muted">{list.length}</span>
              </button>
              {!isCollapsed &&
                list.map((h) => {
                  const key = `${h.path}:${h.line}:${h.col}`;
                  return (
                    <button
                      key={key}
                      onClick={() => openHit(h, false)}
                      onDoubleClick={() => openHit(h, true)}
                      className={cn(
                        "flex w-full items-center gap-2 py-0.5 pl-8 pr-2 text-left font-mono text-[11.5px] text-muted hover:bg-hover hover:text-fg",
                        selected === key && "bg-accent/15 text-fg",
                      )}
                    >
                      <span className="w-7 shrink-0 text-right text-[10px] text-faint">{h.line}</span>
                      <Preview text={h.preview} query={query} regex={regex} />
                    </button>
                  );
                })}
            </div>
          );
        })}
        {!query.trim() && (
          <div className="px-4 py-6 text-center text-xs text-muted">
            Type to search across the project.
            <div className="mt-1 text-faint">Smart case · respects .gitignore</div>
          </div>
        )}
      </div>
    </div>
  );
}
