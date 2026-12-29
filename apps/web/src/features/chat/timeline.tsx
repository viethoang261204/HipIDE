/** Rows of an agent's turn: a dot per step on a thin line, tool calls as plain text, commands as IN / OUT. */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ContentPart, ToolCallStatus } from "@hipide/shared";
import { Check, ChevronDown, ChevronRight, Circle, CircleDot } from "lucide-react";
import { useApp } from "@/stores/app";
import { cn } from "@/components/ui";
import { CopyButton } from "./Markdown";
import { baseToolName, looksLikePath, normalizePath, prettyToolName, stripAnsi, toPrettyJson, toolFamily, toolSummary } from "./utils";

export type PartOf<T extends ContentPart["type"]> = Extract<ContentPart, { type: T }>;
type ToolPart = PartOf<"tool_call">;

export type Tone = "text" | "idle" | "live" | "ok" | "warn" | "err";

export function Row({ tone = "text", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <div className={cn("tl", className)} data-tone={tone}>
      {children}
    </div>
  );
}

const TONE: Record<ToolCallStatus, Tone> = { pending: "idle", running: "live", "awaiting-approval": "warn", done: "ok", error: "err", denied: "err" };

const NAMES: Record<string, string> = {
  bash: "Bash", shell: "Bash", exec: "Bash", run_shell_command: "Bash", powershell: "PowerShell",
  read_file: "Read", read: "Read", view: "Read", write_file: "Write", write: "Write", edit_file: "Edit", edit: "Edit", replace: "Edit", multiedit: "Edit", apply_patch: "Edit",
  list_dir: "List", ls: "List", glob: "Glob", grep: "Grep", web_fetch: "Fetch", webfetch: "Fetch", web_search: "Search web", websearch: "Search web", read_link: "Read link",
  todowrite: "Update todos", todo_write: "Update todos", update_plan: "Update todos", git_status: "Git status", git_diff: "Git diff", message_agent: "Message", task: "Agent", agent: "Agent",
};
const displayName = (tool: string) => NAMES[baseToolName(tool).toLowerCase()] ?? prettyToolName(tool);

// ───────────── thinking ─────────────

export const ThinkingRow = memo(function ThinkingRow({ part, streaming }: { part: PartOf<"thinking">; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  if (!part.text.trim() && !streaming) return null;
  return (
    <Row tone={streaming ? "live" : "text"}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 text-[13px] italic text-muted hover:text-fg">
        {streaming ? "Đang suy nghĩ" : "Suy nghĩ"}
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && <div className="chat-scroll mt-1 max-h-72 overflow-auto whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted">{part.text || "…"}</div>}
    </Row>
  );
});

// ───────────── diffs ─────────────

interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
}

export function parsePatch(patch: string): { lines: DiffLine[]; added: number; removed: number } {
  const lines: DiffLine[] = [];
  for (const raw of patch.split("\n")) {
    if (/^(\+\+\+|---|diff |index |\\ No newline)/.test(raw)) continue;
    if (raw.startsWith("@@")) lines.push({ kind: "hunk", text: raw });
    else if (raw.startsWith("+")) lines.push({ kind: "add", text: raw.slice(1) });
    else if (raw.startsWith("-")) lines.push({ kind: "del", text: raw.slice(1) });
    else lines.push({ kind: "ctx", text: raw.startsWith(" ") ? raw.slice(1) : raw });
  }
  // a line-number header only helps to tell several places apart
  if (lines[0]?.kind === "hunk" && lines.filter((l) => l.kind === "hunk").length === 1) lines.shift();
  while (lines.length && lines[lines.length - 1]!.kind === "ctx" && !lines[lines.length - 1]!.text) lines.pop();
  return { lines, added: lines.filter((l) => l.kind === "add").length, removed: lines.filter((l) => l.kind === "del").length };
}

/** CLI agents report an edit only by its input, so the diff is put together from that */
function diffFromInput(part: ToolPart): DiffLine[] {
  const i = (part.input && typeof part.input === "object" ? part.input : {}) as Record<string, any>;
  const out: DiffLine[] = [];
  const add = (kind: DiffLine["kind"], text: unknown) => {
    if (typeof text === "string" && text) for (const t of text.replace(/\n$/, "").split("\n")) out.push({ kind, text: t });
  };
  if (Array.isArray(i.changes)) {
    for (const c of i.changes) if (typeof c?.diff === "string") out.push(...(/^[+\-@ ]/m.test(c.diff) ? parsePatch(c.diff).lines : parsePatch(c.diff.replace(/^/gm, "+")).lines));
    return out;
  }
  for (const e of Array.isArray(i.edits) ? i.edits : [i]) {
    add("del", e?.old_string);
    add("add", e?.new_string);
  }
  if (!out.length) add("add", i.content);
  return out;
}

const CLAMP = 14;

function DiffBlock({ lines }: { lines: DiffLine[] }) {
  const [open, setOpen] = useState(false);
  if (!lines.length) return null;
  const shown = open ? lines : lines.slice(0, CLAMP);
  return (
    <div className="mt-1 overflow-hidden rounded-md border border-line">
      <div className="chat-scroll max-h-[420px] overflow-auto py-0.5 font-mono text-[12px] leading-[1.5]">
        <div className="w-max min-w-full">
          {shown.map((l, i) => (
            <div key={i} className={cn("whitespace-pre px-2", l.kind === "add" && "bg-ok/15", l.kind === "del" && "bg-err/15", l.kind === "hunk" && "text-faint", l.kind === "ctx" && "text-muted")}>
              <span className={cn("mr-2 inline-block w-2 select-none", l.kind === "add" ? "text-ok" : l.kind === "del" ? "text-err" : "")}>{l.kind === "add" ? "+" : l.kind === "del" ? "-" : ""}</span>
              {l.text || " "}
            </div>
          ))}
        </div>
      </div>
      {lines.length > CLAMP && (
        <button type="button" onClick={() => setOpen((v) => !v)} className="w-full border-t border-line py-0.5 text-[11.5px] text-muted hover:bg-hover hover:text-fg">
          {open ? "Thu gọn" : `Thêm ${lines.length - CLAMP} dòng`}
        </button>
      )}
    </div>
  );
}

const changed = (added: number, removed: number) => [added && `Thêm ${added} dòng`, removed && `${added ? "xoá" : "Xoá"} ${removed} dòng`].filter(Boolean).join(", ");

/** afterEdit: the tool row right above already names this file */
export const DiffRow = memo(function DiffRow({ part, afterEdit }: { part: PartOf<"diff">; afterEdit: boolean }) {
  const parsed = useMemo(() => parsePatch(part.patch), [part.patch]);
  const body = (
    <>
      {!afterEdit && <PathLink path={part.path} diff />}
      <div className="text-[12px] text-muted">{changed(part.added ?? parsed.added, part.removed ?? parsed.removed)}</div>
      <DiffBlock lines={parsed.lines} />
    </>
  );
  return afterEdit ? <div className="tl tl-cont">{body}</div> : <Row tone="ok">{body}</Row>;
});

function PathLink({ path, diff }: { path: string; diff?: boolean }) {
  const openFile = useApp((s) => s.openFile);
  const p = normalizePath(path);
  return (
    <button type="button" title={`Mở ${p}`} onClick={() => openFile(p, diff ? { diff: true } : undefined)} className="min-w-0 truncate text-left text-accent-2 hover:underline">
      {p}
    </button>
  );
}

// ───────────── tools ─────────────

function Todos({ input }: { input: unknown }) {
  const todos = (input as any)?.todos ?? (input as any)?.plan;
  if (!Array.isArray(todos)) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-[13px]">
      {todos.map((t: any, i: number) => {
        const st = t.status ?? t.state;
        const done = st === "completed";
        const doing = st === "in_progress" || st === "inProgress";
        const Icon = done ? Check : doing ? CircleDot : Circle;
        return (
          <li key={i} className="flex items-start gap-2">
            <Icon size={13} className={cn("mt-[3px] shrink-0", done ? "text-ok" : doing ? "text-clay" : "text-faint")} />
            <span className={cn(done && "text-faint line-through", doing && "font-medium")}>{t.content ?? t.step ?? t.title ?? String(t)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** one line of the IN / OUT box; long text is clamped until clicked */
function Io({ label, text, live, error }: { label: string; text: string; live?: boolean; error?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (live && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text, live]);
  return (
    <div className="group/io relative flex gap-3 px-2.5 py-1.5 [&+&]:border-t [&+&]:border-line">
      <span className="w-6 shrink-0 select-none font-mono text-[11px] leading-[18px] text-faint">{label}</span>
      <pre
        ref={ref}
        onClick={() => !window.getSelection()?.toString() && setOpen((v) => !v)}
        className={cn("chat-scroll min-w-0 flex-1 cursor-pointer overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-[18px]", open ? "max-h-[480px]" : "max-h-[72px] overflow-hidden", error && "text-err")}
      >
        {text || (live ? "…" : "(không có output)")}
      </pre>
      {text && <CopyButton text={text} className="absolute right-1 top-1 bg-panel opacity-0 focus-visible:opacity-100 group-hover/io:opacity-100" />}
    </div>
  );
}

export const ToolRow = memo(function ToolRow({ part, hasDiff }: { part: ToolPart; hasDiff: boolean }) {
  const fam = toolFamily(part.tool);
  const summary = useMemo(() => toolSummary(part.tool, part.input), [part.tool, part.input]);
  const output = useMemo(() => (part.output ? stripAnsi(part.output).trim() : ""), [part.output]);
  const diff = useMemo(() => (fam === "edit" && !hasDiff && part.status !== "error" ? diffFromInput(part) : []), [fam, hasDiff, part]);
  const [open, setOpen] = useState(false);
  const failed = part.status === "error" || part.status === "denied" || !!part.isError;
  const live = part.status === "running";
  const desc = str((part.input as any)?.description);
  const changes = (part.input as any)?.changes;
  const path = fam === "edit" && Array.isArray(changes) && changes[0]?.path ? String(changes[0].path) : summary;
  const isPath = (fam === "read" || fam === "edit") && !!path && looksLikePath(normalizePath(path).split("/").pop() ?? "");
  const boxed = fam === "bash";
  const expandable = !boxed && fam !== "edit" && fam !== "todo" && (!!output || !!part.input);

  return (
    <Row tone={failed && part.status === "done" ? "err" : TONE[part.status]}>
      <div className="flex min-w-0 items-baseline gap-2 text-[13px]">
        <span className="shrink-0 font-semibold">{displayName(part.tool)}</span>
        {isPath ? (
          <PathLink path={path} />
        ) : (
          <span className={cn("min-w-0 truncate", boxed ? "text-muted" : "font-mono text-[12px] text-muted")} title={boxed ? undefined : summary}>
            {boxed ? (desc ?? "") : fam === "todo" ? "" : summary}
          </span>
        )}
        {fam === "edit" && Array.isArray(changes) && changes.length > 1 && <span className="shrink-0 text-muted">và {changes.length - 1} file khác</span>}
        {part.status === "awaiting-approval" && <span className="shrink-0 text-[12px] text-warn">đang chờ bạn duyệt</span>}
        {part.status === "denied" && <span className="shrink-0 text-[12px] text-err">không được phép</span>}
        {expandable && (
          <button type="button" aria-label={open ? "Thu gọn" : "Xem chi tiết"} aria-expanded={open} onClick={() => setOpen((v) => !v)} className="shrink-0 self-center text-faint hover:text-fg">
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        )}
      </div>
      {boxed && (
        <div className="mt-1 overflow-hidden rounded-md border border-line bg-panel">
          <Io label="IN" text={summary} />
          {(output || live || part.status === "done") && <Io label="OUT" text={output} live={live} error={failed} />}
        </div>
      )}
      {fam === "todo" && <Todos input={part.input} />}
      {diff.length > 0 && (
        <>
          <div className="text-[12px] text-muted">{changed(diff.filter((l) => l.kind === "add").length, diff.filter((l) => l.kind === "del").length)}</div>
          <DiffBlock lines={diff} />
        </>
      )}
      {failed && !boxed && output && !open && <div className="line-clamp-3 whitespace-pre-wrap break-words text-[12px] text-err">{output}</div>}
      {open && (
        <div className="mt-1 overflow-hidden rounded-md border border-line bg-panel">
          <Io label="IN" text={toPrettyJson(part.input)} />
          {(output || live) && <Io label="OUT" text={output} live={live} error={failed} />}
        </div>
      )}
    </Row>
  );
});

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** a run of finished look-ups says little one by one */
export const isLookup = (p: ContentPart): p is ToolPart => p.type === "tool_call" && p.status === "done" && !p.isError && ["read", "grep"].includes(toolFamily(p.tool));

export function LookupGroup({ parts }: { parts: ToolPart[] }) {
  const [open, setOpen] = useState(false);
  const greps = parts.filter((p) => /^(grep|search|glob|fs_search|codebase_search)$/i.test(baseToolName(p.tool))).length;
  const reads = parts.length - greps;
  const label = [reads && `Đọc ${reads} mục`, greps && `${reads ? "tìm" : "Tìm"} ${greps} lần`].filter(Boolean).join(", ");
  return (
    <>
      <Row tone="ok">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg">
          {label}
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </Row>
      {open && parts.map((p) => <ToolRow key={p.callId} part={p} hasDiff={false} />)}
    </>
  );
}
