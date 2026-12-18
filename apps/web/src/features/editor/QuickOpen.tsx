import { useEffect, useMemo, useRef, useState } from "react";
import { History, Search } from "lucide-react";
import type { ID } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { cn, Spinner } from "@/components/ui";
import { useEditor } from "./store";
import { FileIcon, basename, dirname } from "./fileIcons";

/** Highlight a fuzzy subsequence match of `q` in `text`. */
function Highlight({ text, q }: { text: string; q: string }) {
  const parts = useMemo(() => {
    if (!q) return [{ s: text, m: false }];
    const out: { s: string; m: boolean }[] = [];
    const lower = text.toLowerCase();
    const ql = q.toLowerCase();
    // prefer a contiguous match
    const at = lower.indexOf(ql);
    if (at >= 0) return [{ s: text.slice(0, at), m: false }, { s: text.slice(at, at + q.length), m: true }, { s: text.slice(at + q.length), m: false }];
    let qi = 0;
    for (let i = 0; i < text.length; i++) {
      const m = qi < ql.length && lower[i] === ql[qi];
      if (m) qi++;
      const last = out[out.length - 1];
      if (last && last.m === m) last.s += text[i];
      else out.push({ s: text[i], m });
    }
    return qi === ql.length ? out : [{ s: text, m: false }];
  }, [text, q]);
  return (
    <>
      {parts.map((p, i) =>
        p.m ? (
          <span key={i} className="font-semibold text-accent">
            {p.s}
          </span>
        ) : (
          <span key={i}>{p.s}</span>
        ),
      )}
    </>
  );
}

export function QuickOpen({ projectId }: { projectId: ID }) {
  const open = useEditor((s) => s.quickOpen);
  const setOpen = useEditor((s) => s.setQuickOpen);
  const recent = useEditor((s) => s.recent[projectId]) ?? [];
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // "path:line" support
  const m = /^(.*?)(?::(\d+))?$/.exec(query.trim());
  const fileQuery = m?.[1] ?? "";
  const line = m?.[2] ? Number(m[2]) : undefined;

  useEffect(() => {
    if (open) {
      setQuery("");
      setSel(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !fileQuery) {
      setResults([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await rpc("fs.findFiles", { projectId, query: fileQuery, limit: 80 });
        if (!cancelled) {
          setResults(r);
          setSel(0);
        }
      } catch {
        if (!cancelled) setResults([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 110);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [open, fileQuery, projectId]);

  const items = fileQuery ? results : recent;

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!open) return null;

  const choose = (path: string) => {
    setOpen(false);
    useEditor.getState().open(projectId, path, { kind: "file", preview: false, line });
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-center bg-black/30 pt-[12vh]" onMouseDown={() => setOpen(false)}>
      <div className="flex h-fit max-h-[60vh] w-[600px] flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-line px-3">
          <Search size={14} className="text-faint" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Go to file…  (tip: name:42 jumps to line 42)"
            className="h-10 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSel((s) => Math.min(items.length - 1, s + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel((s) => Math.max(0, s - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                const it = items[sel];
                if (it) choose(it);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setOpen(false);
              }
            }}
          />
          {loading && <Spinner className="h-3.5 w-3.5 text-faint" />}
        </div>
        <div ref={listRef} className="min-h-0 overflow-auto py-1">
          {!fileQuery && recent.length > 0 && (
            <div className="flex items-center gap-1.5 px-3 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-faint">
              <History size={11} /> Recently opened
            </div>
          )}
          {items.map((p, i) => (
            <button
              key={p}
              data-idx={i}
              onMouseEnter={() => setSel(i)}
              onClick={() => choose(p)}
              className={cn("flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px]", i === sel ? "bg-accent/15 text-fg" : "text-fg/90 hover:bg-hover")}
            >
              <FileIcon name={basename(p)} />
              <span className="shrink-0">
                <Highlight text={basename(p)} q={fileQuery.split("/").pop() ?? ""} />
              </span>
              <span className="truncate text-xs text-faint">{dirname(p)}</span>
            </button>
          ))}
          {fileQuery && !loading && results.length === 0 && <div className="px-3 py-6 text-center text-xs text-muted">No matching files</div>}
          {!fileQuery && recent.length === 0 && <div className="px-3 py-6 text-center text-xs text-muted">Type to search files by name</div>}
        </div>
      </div>
    </div>
  );
}
