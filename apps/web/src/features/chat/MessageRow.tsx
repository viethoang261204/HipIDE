import { memo, useMemo, useState, type ReactNode } from "react";
import type { ContentPart, ID, Message } from "@hipide/shared";
import { ChevronDown, ChevronRight, MessagesSquare } from "lucide-react";
import { AgentAvatar, cn } from "@/components/ui";
import { useAccounts, useAgent, useDataStore } from "@/stores/data";
import { useChatStore, useMessage } from "./store";
import { Markdown, CopyButton } from "./Markdown";
import { AttachmentPart, ImagePart, LinkPart, TaskRefPart } from "./parts";
import { DiffRow, LookupGroup, Row, ThinkingRow, ToolRow, isLookup, type PartOf } from "./timeline";
import { agentModel, baseToolName, fmtTime, fmtUsage, shortModel, toolFamily } from "./utils";

function plainText(m: Message): string {
  return m.parts
    .filter((p): p is PartOf<"text"> => p.type === "text")
    .map((p) => p.text)
    .join("\n\n")
    .trim();
}

/** bookkeeping the task chip and the message itself already show */
const QUIET_TOOLS = new Set(["claim_task", "delegate_task", "list_tasks", "list_agents", "update_task", "report_to_user", "ExitPlanMode", "ToolSearch"]);
const isQuiet = (p: ContentPart) => p.type === "tool_call" && QUIET_TOOLS.has(baseToolName(p.tool));

/** the steps of an agent's turn, in order */
function Steps({ m }: { m: Message }) {
  const out: ReactNode[] = [];
  const parts = m.parts.filter((p) => !isQuiet(p));
  const last = parts.length - 1;
  const seenTasks = new Set<ID>();
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    switch (p.type) {
      case "text":
        if (p.text.trim() || (m.streaming && i === last)) {
          out.push(
            <Row key={i}>
              <Markdown text={p.text} streaming={m.streaming && i === last} />
            </Row>,
          );
        }
        break;
      case "thinking":
        out.push(<ThinkingRow key={i} part={p} streaming={m.streaming && i === last} />);
        break;
      case "tool_call": {
        let end = i;
        while (end < parts.length && isLookup(parts[end]!)) end++;
        if (end - i >= 3) {
          out.push(<LookupGroup key={i} parts={parts.slice(i, end) as PartOf<"tool_call">[]} />);
          i = end - 1;
          break;
        }
        out.push(<ToolRow key={i} part={p} hasDiff={parts[i + 1]?.type === "diff"} />);
        break;
      }
      case "diff": {
        const prev = parts[i - 1];
        out.push(<DiffRow key={i} part={p} afterEdit={prev?.type === "tool_call" && toolFamily(prev.tool) === "edit"} />);
        break;
      }
      case "link":
        out.push(
          <Row key={i}>
            <LinkPart part={p} />
          </Row>,
        );
        break;
      case "image":
        out.push(
          <Row key={i}>
            <ImagePart part={p} />
          </Row>,
        );
        break;
      case "attachment":
        out.push(
          <Row key={i}>
            <AttachmentPart part={p} />
          </Row>,
        );
        break;
      case "task_ref":
        if (seenTasks.has(p.taskId)) break;
        seenTasks.add(p.taskId);
        out.push(
          <Row key={i} tone="ok">
            <TaskRefPart taskId={p.taskId} />
          </Row>,
        );
        break;
    }
  }
  return <>{out}</>;
}

function AgentName({ agentId, fallback }: { agentId: ID | null; fallback?: string }) {
  const a = useAgent(agentId);
  if (!a) return <span className="text-muted">{fallback ?? "?"}</span>;
  return (
    <span className="inline-flex items-center gap-1">
      <AgentAvatar avatar={a.avatar} color={a.color} size={15} />
      <span className="font-medium text-fg">{a.name}</span>
    </span>
  );
}

// ───────────── variants ─────────────

function UserMessage({ m }: { m: Message }) {
  const text = plainText(m);
  const extras = m.parts.filter((p) => p.type !== "text");
  return (
    <div className="group relative my-2 rounded-xl border border-line bg-elev px-3 py-2">
      {extras.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {extras.map((p, i) => (p.type === "attachment" ? <AttachmentPart key={i} part={p} /> : p.type === "link" ? <LinkPart key={i} part={p} /> : p.type === "image" ? <ImagePart key={i} part={p} /> : null))}
        </div>
      )}
      {text && <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">{text}</div>}
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-elev pl-1.5 text-[11.5px] text-faint opacity-0 focus-within:opacity-100 group-hover:opacity-100">
        <span>{fmtTime(m.createdAt)}</span>
        {text && <CopyButton text={text} />}
      </div>
    </div>
  );
}

function AgentMessage({ m, grouped, team }: { m: Message; grouped: boolean; team: boolean }) {
  const agent = useAgent(m.agentId);
  const accounts = useAccounts();
  const runModel = useDataStore((s) => (m.runId ? s.runs[m.runId]?.model : undefined));
  const model = runModel ?? agentModel(agent, accounts);
  const usage = fmtUsage(m.usage);
  const text = plainText(m);
  return (
    <div className={cn("group", grouped ? "" : "pt-1")}>
      {team && !grouped && (
        <div className="mb-1 flex h-6 min-w-0 items-center gap-2 text-[13px]">
          <AgentAvatar avatar={agent?.avatar ?? "🤖"} color={agent?.color ?? "#555"} size={20} />
          <span className="font-semibold">{agent?.name ?? "Agent"}</span>
          {m.toAgentId && (
            <span className="inline-flex items-center gap-1 text-[12px] text-muted">
              gửi <AgentName agentId={m.toAgentId} />
            </span>
          )}
          <span className="text-[11.5px] text-faint">{fmtTime(m.createdAt)}</span>
        </div>
      )}
      <div className="tl-list">
        <Steps m={m} />
      </div>
      {!m.streaming && (text || usage) && (
        <div className="flex h-5 items-center gap-2 pl-5 text-[11.5px] text-faint opacity-0 focus-within:opacity-100 group-hover:opacity-100">
          {text && <CopyButton text={text} className="-ml-1.5" />}
          {model && <span className="truncate">{shortModel(model)}</span>}
          {usage && <span className="truncate tabular-nums">{usage}</span>}
          {!team && <span>{fmtTime(m.createdAt)}</span>}
        </div>
      )}
    </div>
  );
}

function InternalMessage({ m }: { m: Message }) {
  const [open, setOpen] = useState(false);
  const text = plainText(m);
  const firstLine = useMemo(() => text.replace(/\s+/g, " ").slice(0, 220), [text]);
  return (
    <div className="py-0.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-1 text-left text-[12px] text-muted hover:text-fg">
        {open ? <ChevronDown className="h-3 w-3 shrink-0 text-faint" /> : <ChevronRight className="h-3 w-3 shrink-0 text-faint" />}
        <MessagesSquare className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0">
          <AgentName agentId={m.agentId} fallback={m.role === "user" ? "Bạn" : "HipIDE"} />
        </span>
        <span className="shrink-0 text-faint">nhắn riêng</span>
        <span className="shrink-0">{m.toAgentId ? <AgentName agentId={m.toAgentId} /> : <span className="text-muted">cả nhóm</span>}</span>
        <span className={cn("min-w-0 flex-1 truncate", m.streaming && "chat-shimmer")}>{firstLine}</span>
      </button>
      {open && (
        <div className="tl-list ml-4">
          <Steps m={m} />
        </div>
      )}
    </div>
  );
}

function SystemMessage({ m }: { m: Message }) {
  const text = plainText(m).replace(/^⚠️\s*/, "");
  const bad = /^(error|lỗi)\b/i.test(text) || plainText(m).startsWith("⚠️");
  return (
    <div className="tl-list">
      <Row tone={bad ? "err" : "idle"}>
        <span className={cn("whitespace-pre-wrap break-words text-[13px]", bad ? "text-err" : "text-muted")}>{text || "…"}</span>
      </Row>
    </div>
  );
}

export const MessageRow = memo(function MessageRow({ threadId, id, prevId, team }: { threadId: ID; id: ID; prevId: ID | null; team: boolean }) {
  const m = useMessage(threadId, id);
  // same agent, public, consecutive, within 3 minutes
  const grouped = useChatStore((s) => {
    if (!prevId || !m || m.role !== "agent" || m.visibility !== "public") return false;
    const p = s.threads[threadId]?.byId[prevId];
    return !!p && p.role === "agent" && p.visibility === "public" && p.agentId === m.agentId && p.toAgentId === m.toAgentId && m.createdAt - p.createdAt < 180_000;
  });
  // notes from HipIDE to one agent are not part of the conversation
  if (!m || (m.role === "system" && m.visibility === "internal")) return null;
  let body: ReactNode;
  if (m.visibility === "internal") body = <InternalMessage m={m} />;
  else if (m.role === "user") body = <UserMessage m={m} />;
  else if (m.role === "system") body = <SystemMessage m={m} />;
  else body = <AgentMessage m={m} grouped={grouped} team={team} />;
  return (
    <div className={cn("chat-row", !m.streaming && "chat-row-static")} data-mid={m.id}>
      {body}
    </div>
  );
});
