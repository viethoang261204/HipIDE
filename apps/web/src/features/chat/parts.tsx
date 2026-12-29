import { memo, useState } from "react";
import type { ContentPart, ID } from "@hipide/shared";
import { AlertTriangle, ChevronDown, ChevronRight, Globe, HardDrive, Link2, ListTodo, Paperclip } from "lucide-react";
import { httpBase } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { cn } from "@/components/ui";
import { useAgent } from "@/stores/data";
import { Markdown } from "./Markdown";
import { useTask } from "./store";
import { fmtBytes, hostOf, isGoogleUrl, useChatCtx } from "./utils";

type PartOf<T extends ContentPart["type"]> = Extract<ContentPart, { type: T }>;

// ───────────── links ─────────────

export function Favicon({ url, className }: { url: string; className?: string }) {
  const [err, setErr] = useState(false);
  const host = hostOf(url);
  if (isGoogleUrl(url)) return <HardDrive className={cn("h-3.5 w-3.5 text-muted", className)} />;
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
      <a href={url} target="_blank" rel="noreferrer" className="inline-block overflow-hidden rounded-lg bg-elev" title={`${part.name} · ${fmtBytes(part.size)}`}>
        <img src={url} alt={part.name} loading="lazy" className="block max-h-48 max-w-[280px] object-contain" />
      </a>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex max-w-[260px] items-center gap-2 rounded-lg bg-elev px-2.5 py-1.5 text-[12px]"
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
  in_progress: "text-clay",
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
  const openSide = useApp((s) => s.openSide);
  return (
    <button
      type="button"
      onClick={() => openSide("tasks")}
      className="my-0.5 mr-1 inline-flex max-w-full items-center gap-1.5 rounded-md bg-elev px-2 py-1 text-[12px]"
      title={task?.description}
    >
      <ListTodo className={cn("h-3.5 w-3.5 shrink-0", TASK_TONE[task?.status ?? "todo"])} />
      <span className="truncate text-fg">{task?.title ?? `Task ${taskId.slice(0, 6)}`}</span>
      {task && <span className={cn("shrink-0 text-[10.5px]", TASK_TONE[task.status])}>{task.status.replace("_", " ")}</span>}
      {assignee && (
        <span className="shrink-0 text-[11px] text-muted">
          → {assignee.name}
        </span>
      )}
    </button>
  );
}

