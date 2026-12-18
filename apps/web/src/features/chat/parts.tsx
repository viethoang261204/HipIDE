import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalRequest, ContentPart, ID } from "@hipide/shared";
import {
  AlertTriangle,
  Ban,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  FileDiff,
  FileText,
  GitBranch,
  Globe,
  HardDrive,
  Link2,
  ListTodo,
  Paperclip,
  Pencil,
  Plug,
  Search,
  SquareTerminal,
  Users,
  Wrench,
  X,
} from "lucide-react";
import { httpBase } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { Spinner, cn } from "@/components/ui";
import { useAgent } from "@/stores/data";
import { Markdown, CopyButton } from "./Markdown";
import { useTask } from "./store";
import { fmtBytes, hostOf, isGoogleUrl, prettyToolName, stripAnsi, toPrettyJson, toolFamily, toolSummary, useChatCtx, type ToolFamily } from "./utils";
import { ApprovalButtons } from "./ApprovalCard";

type PartOf<T extends ContentPart["type"]> = Extract<ContentPart, { type: T }>;

// ───────────── thinking ─────────────

export const ThinkingPart = memo(function ThinkingPart({ part, streaming }: { part: PartOf<"thinking">; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  const words = part.text.trim() ? part.text.trim().split(/\s+/).length : 0;
  return (
    <div className="my-1">
      <button type="button" onClick={() => setOpen((v) => !v)} className="group inline-flex items-center gap-1.5 rounded-md py-0.5 text-[12px] text-muted hover:text-fg">
        <Brain className="h-3.5 w-3.5" />
        <span className={cn(streaming && "chat-shimmer font-medium")}>{streaming ? "Thinking…" : "Thought"}</span>
        {!streaming && words > 0 && <span className="text-faint">· {words} words</span>}
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3 opacity-60 group-hover:opacity-100" />}
      </button>
      {open && (
        <div className="chat-scroll mt-1 max-h-72 overflow-auto border-l-2 border-line pl-3 text-[12.5px] italic text-muted whitespace-pre-wrap">{part.text || "…"}</div>
      )}
    </div>
  );
});

// ───────────── tool calls ─────────────

const FAMILY_ICON: Record<ToolFamily, typeof Wrench> = {
  read: FileText,
  edit: Pencil,
  bash: SquareTerminal,
  grep: Search,
  web: Globe,
  drive: HardDrive,
  delegate: Users,
  mcp: Plug,
  git: GitBranch,
  todo: ListTodo,
  other: Wrench,
};

const FAMILY_TINT: Record<ToolFamily, string> = {
  read: "text-sky-400",
  edit: "text-amber-400",
  bash: "text-emerald-400",
  grep: "text-violet-400",
  web: "text-cyan-400",
  drive: "text-yellow-400",
  delegate: "text-pink-400",
  mcp: "text-indigo-400",
  git: "text-orange-400",
  todo: "text-teal-400",
  other: "text-muted",
};

function StatusIcon({ status }: { status: PartOf<"tool_call">["status"] }) {
  switch (status) {
    case "pending":
      return <CircleDashed className="h-3.5 w-3.5 text-faint" />;
    case "awaiting-approval":
      return <AlertTriangle className="h-3.5 w-3.5 text-warn chat-pulse-dot" />;
    case "running":
      return <Spinner className="h-3 w-3 text-accent border-[1.5px]" />;
    case "done":
      return <Check className="h-3.5 w-3.5 text-ok" />;
    case "error":
      return <X className="h-3.5 w-3.5 text-err" />;
    case "denied":
      return <Ban className="h-3.5 w-3.5 text-err/80" />;
  }
}

function TodoList({ input }: { input: unknown }) {
  const todos = (input as any)?.todos ?? (input as any)?.plan;
  if (!Array.isArray(todos)) return null;
  return (
    <ul className="space-y-0.5 px-3 py-2 text-[12px]">
      {todos.map((t: any, i: number) => {
        const st = t.status ?? t.state;
        return (
          <li key={i} className="flex items-start gap-2">
            {st === "completed" ? <Check className="mt-0.5 h-3 w-3 text-ok" /> : st === "in_progress" ? <Spinner className="mt-0.5 h-3 w-3 border-[1.5px] text-accent" /> : <CircleDashed className="mt-0.5 h-3 w-3 text-faint" />}
            <span className={cn(st === "completed" && "text-muted line-through")}>{t.content ?? t.step ?? t.title ?? String(t)}</span>
          </li>
        );
      })}
    </ul>
  );
}

export const ToolCallPart = memo(function ToolCallPart({ part, approval }: { part: PartOf<"tool_call">; approval?: ApprovalRequest }) {
  const fam = toolFamily(part.tool);
  const Icon = FAMILY_ICON[fam];
  const summary = useMemo(() => toolSummary(part.tool, part.input), [part.tool, part.input]);
  const isBash = fam === "bash";
  const live = part.status === "running";
  const [open, setOpen] = useState(false);
  const autoOpen = (isBash && live && !!part.output) || part.status === "awaiting-approval" || fam === "todo";
  const expanded = open || autoOpen;
  const output = useMemo(() => (part.output ? stripAnsi(part.output) : ""), [part.output]);
  const inputText = useMemo(() => toPrettyJson(part.input), [part.input]);
  const outRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (live && outRef.current) outRef.current.scrollTop = outRef.current.scrollHeight;
  }, [output, live]);

  const outLines = output ? output.split("\n").length : 0;

  return (
    <div
      className={cn(
        "my-1 overflow-hidden rounded-lg border bg-panel/60 text-[12px] transition-colors",
        part.status === "awaiting-approval" ? "border-warn/40" : part.status === "error" || part.isError ? "border-err/30" : "border-line",
      )}
    >
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-hover/60">
        <Icon className={cn("h-3.5 w-3.5 shrink-0", FAMILY_TINT[fam])} />
        <span className="shrink-0 font-medium text-fg">{prettyToolName(part.tool)}</span>
        <span className={cn("min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted", live && "chat-shimmer")}>{summary}</span>
        {!expanded && outLines > 0 && part.status === "done" && <span className="shrink-0 text-[10.5px] text-faint">{outLines} lines</span>}
        <StatusIcon status={part.status} />
        {expanded ? <ChevronDown className="h-3 w-3 shrink-0 text-faint" /> : <ChevronRight className="h-3 w-3 shrink-0 text-faint" />}
      </button>
      {approval && part.status === "awaiting-approval" && (
        <div className="flex items-center gap-2 border-t border-warn/30 bg-warn/5 px-2.5 py-1.5">
          <span className="flex-1 truncate text-[11.5px] text-warn">{approval.summary || "Cần bạn cho phép"}</span>
          <ApprovalButtons approval={approval} compact />
        </div>
      )}
      {expanded && (
        <div className="border-t border-line/70 bg-bg/40">
          {fam === "todo" ? (
            <TodoList input={part.input} />
          ) : (
            <>
              {inputText && !(isBash && summary && inputText.length < 400 && open === false) && (
                <div className="relative">
                  <div className="flex items-center justify-between px-2.5 pt-1.5 text-[10px] uppercase tracking-wide text-faint">
                    <span>Input</span>
                    <CopyButton text={inputText} />
                  </div>
                  <pre className="chat-scroll max-h-56 overflow-auto px-2.5 pb-2 font-mono text-[11.5px] leading-relaxed text-muted whitespace-pre-wrap break-all">{inputText}</pre>
                </div>
              )}
              {(output || live) && (
                <div className="border-t border-line/50">
                  <div className="flex items-center justify-between px-2.5 pt-1.5 text-[10px] uppercase tracking-wide text-faint">
                    <span>{part.isError || part.status === "error" ? "Error" : "Output"}</span>
                    {output && <CopyButton text={output} />}
                  </div>
                  <pre
                    ref={outRef}
                    className={cn(
                      "chat-scroll max-h-72 overflow-auto px-2.5 pb-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-all",
                      part.isError || part.status === "error" ? "text-err/90" : "text-fg/85",
                    )}
                  >
                    {output || (live ? "…" : "")}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
});

// ───────────── diff ─────────────

export function parsePatch(patch: string) {
  const lines: Array<{ kind: "add" | "del" | "ctx" | "hunk"; text: string }> = [];
  let added = 0;
  let removed = 0;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ") || raw.startsWith("\\ No newline")) continue;
    if (raw.startsWith("@@")) lines.push({ kind: "hunk", text: raw });
    else if (raw.startsWith("+")) lines.push({ kind: "add", text: raw.slice(1) }), added++;
    else if (raw.startsWith("-")) lines.push({ kind: "del", text: raw.slice(1) }), removed++;
    else lines.push({ kind: "ctx", text: raw.startsWith(" ") ? raw.slice(1) : raw });
  }
  while (lines.length && lines[lines.length - 1]!.kind === "ctx" && !lines[lines.length - 1]!.text) lines.pop();
  return { lines, added, removed };
}

export const DiffPart = memo(function DiffPart({ part }: { part: PartOf<"diff"> }) {
  const openFile = useApp((s) => s.openFile);
  const parsed = useMemo(() => parsePatch(part.patch), [part.patch]);
  const [open, setOpen] = useState(false);
  const added = part.added ?? parsed.added;
  const removed = part.removed ?? parsed.removed;
  const MAX = 14;
  const shown = open ? parsed.lines : parsed.lines.slice(0, MAX);
  const name = part.path.split("/").pop();
  const dir = part.path.slice(0, part.path.length - (name?.length ?? 0));
  return (
    <div className="my-1.5 overflow-hidden rounded-lg border border-line bg-panel/60 text-[12px]">
      <button type="button" onClick={() => openFile(part.path, { diff: true })} className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-hover/60" title="Open diff in editor">
        <FileDiff className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span className="min-w-0 truncate font-mono text-[11.5px]">
          <span className="text-faint">{dir}</span>
          <span className="text-fg">{name}</span>
        </span>
        <span className="ml-auto shrink-0 font-mono text-[11px]">
          <span className="text-ok">+{added}</span> <span className="text-err">-{removed}</span>
        </span>
      </button>
      {parsed.lines.length > 0 && (
        <div className="chat-scroll max-h-[360px] overflow-auto border-t border-line/70 bg-bg/50 py-1 font-mono text-[11.5px] leading-[1.55]">
          {shown.map((l, i) => (
            <div
              key={i}
              className={cn(
                "flex whitespace-pre px-2.5",
                l.kind === "add" && "bg-ok/10 text-[#7ee2a0]",
                l.kind === "del" && "bg-err/10 text-[#ff9a9a]",
                l.kind === "hunk" && "text-accent-2/70 py-0.5",
                l.kind === "ctx" && "text-muted",
              )}
            >
              <span className="mr-2 inline-block w-2 select-none text-faint">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : l.kind === "hunk" ? "" : " "}</span>
              {l.text || " "}
            </div>
          ))}
        </div>
      )}
      {parsed.lines.length > MAX && (
        <button type="button" onClick={() => setOpen((v) => !v)} className="w-full border-t border-line/70 py-1 text-[11px] text-muted hover:bg-hover hover:text-fg">
          {open ? "Thu gọn" : `+${parsed.lines.length - MAX} dòng nữa`}
        </button>
      )}
    </div>
  );
});

// ───────────── links ─────────────

export function Favicon({ url, className }: { url: string; className?: string }) {
  const [err, setErr] = useState(false);
  const host = hostOf(url);
  if (isGoogleUrl(url)) return <HardDrive className={cn("h-3.5 w-3.5 text-yellow-400", className)} />;
  if (err || !host) return <Globe className={cn("h-3.5 w-3.5 text-muted", className)} />;
  return <img src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`} alt="" className={cn("h-3.5 w-3.5 rounded-sm", className)} onError={() => setErr(true)} />;
}

export const LinkPart = memo(function LinkPart({ part }: { part: PartOf<"link"> }) {
  const [open, setOpen] = useState(false);
  const hasPreview = !!part.preview;
  return (
    <div className={cn("my-1 overflow-hidden rounded-lg border bg-panel/60 text-[12px]", part.error ? "border-err/30" : "border-line")}>
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <Favicon url={part.url} />
        <div className="min-w-0 flex-1">
          <a href={part.url} target="_blank" rel="noreferrer noopener" className="block truncate font-medium text-fg hover:underline">
            {part.title || part.url}
          </a>
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-faint">
            <span className="truncate">{hostOf(part.url)}</span>
            {part.via && (
              <span className="shrink-0 rounded bg-elev px-1 text-muted" title="Đọc bằng connector">
                via {part.via}
              </span>
            )}
          </div>
        </div>
        {part.error ? (
          <span className="flex max-w-[45%] items-center gap-1 truncate text-[11px] text-err" title={part.error}>
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span className="truncate">{part.error}</span>
          </span>
        ) : hasPreview ? (
          <button type="button" onClick={() => setOpen((v) => !v)} className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-hover hover:text-fg">
            {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />} Preview
          </button>
        ) : (
          <Link2 className="h-3 w-3 shrink-0 text-faint" />
        )}
      </div>
      {open && part.preview && (
        <div className="chat-scroll max-h-80 overflow-auto border-t border-line/70 bg-bg/40 px-3 py-2">
          <Markdown text={part.preview.length > 20000 ? part.preview.slice(0, 20000) + "\n\n…" : part.preview} className="text-[12.5px]" />
        </div>
      )}
    </div>
  );
});

// ───────────── attachments / images ─────────────

export function attachmentUrl(id: ID) {
  return `${httpBase()}/api/attachments/${encodeURIComponent(id)}`;
}

export function AttachmentPart({ part }: { part: PartOf<"attachment"> }) {
  const url = attachmentUrl(part.attachmentId);
  if (part.mime.startsWith("image/")) {
    return (
      <a href={url} target="_blank" rel="noreferrer" className="inline-block overflow-hidden rounded-lg border border-line bg-elev hover:border-accent/60" title={`${part.name} · ${fmtBytes(part.size)}`}>
        <img src={url} alt={part.name} loading="lazy" className="block max-h-48 max-w-[280px] object-contain" />
      </a>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex max-w-[260px] items-center gap-2 rounded-lg border border-line bg-elev px-2.5 py-1.5 text-[12px] hover:border-accent/60"
    >
      <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted" />
      <span className="truncate text-fg">{part.name}</span>
      <span className="shrink-0 text-[11px] text-faint">{fmtBytes(part.size)}</span>
    </a>
  );
}

export function ImagePart({ part }: { part: PartOf<"image"> }) {
  return (
    <a href={part.url} target="_blank" rel="noreferrer" className="my-1 inline-block overflow-hidden rounded-lg border border-line">
      <img src={part.url} alt={part.alt ?? ""} loading="lazy" className="block max-h-80 max-w-full object-contain" />
    </a>
  );
}

// ───────────── tasks ─────────────

const TASK_TONE: Record<string, string> = {
  todo: "text-muted",
  in_progress: "text-accent",
  blocked: "text-warn",
  review: "text-accent-2",
  done: "text-ok",
  failed: "text-err",
  cancelled: "text-faint",
};

export function TaskRefPart({ taskId }: { taskId: ID }) {
  const { threadId } = useChatCtx();
  const task = useTask(threadId, taskId);
  const assignee = useAgent(task?.assigneeAgentId ?? null);
  const setRightPanel = useApp((s) => s.setRightPanel);
  return (
    <button
      type="button"
      onClick={() => setRightPanel("tasks")}
      className="my-0.5 mr-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-elev px-2 py-1 text-[12px] hover:border-accent/50"
      title={task?.description}
    >
      <ListTodo className={cn("h-3.5 w-3.5 shrink-0", TASK_TONE[task?.status ?? "todo"])} />
      <span className="truncate text-fg">{task?.title ?? `Task ${taskId.slice(0, 6)}`}</span>
      {task && <span className={cn("shrink-0 text-[10.5px]", TASK_TONE[task.status])}>{task.status.replace("_", " ")}</span>}
      {assignee && (
        <span className="shrink-0 text-[11px] text-muted">
          → {assignee.avatar} {assignee.name}
        </span>
      )}
    </button>
  );
}

