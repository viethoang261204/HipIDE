import { memo, useMemo, useState, type ReactNode } from "react";
import type { ApprovalRequest, ContentPart, ID, Message } from "@hipide/shared";
import { ChevronDown, ChevronRight, Info, MessagesSquare } from "lucide-react";
import { AgentAvatar, cn } from "@/components/ui";
import { ModelIcon } from "@/components/AiIcon";
import { useAccounts, useAgent } from "@/stores/data";
import { useChatStore, useMessage } from "./store";
import { Markdown, CopyButton } from "./Markdown";
import { AttachmentPart, DiffPart, ImagePart, LinkPart, TaskRefPart, ThinkingPart, ToolCallPart } from "./parts";
import { agentModel, baseToolName, fmtTime, fmtUsage, shortModel } from "./utils";

function plainText(m: Message): string {
  return m.parts
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n\n")
    .trim();
}

/** board bookkeeping: the task chip and the message itself already say it */
const QUIET_TOOLS = new Set(["claim_task", "delegate_task", "list_tasks", "list_agents", "update_task", "report_to_user"]);
const isQuiet = (p: ContentPart) => p.type === "tool_call" && QUIET_TOOLS.has(baseToolName(p.tool));

/** render parts, grouping consecutive attachments / task refs into one wrapping row */
function Parts({ m, approvals, tone }: { m: Message; approvals: Map<string, ApprovalRequest>; tone: "agent" | "user" }) {
  const out: ReactNode[] = [];
  let lastTextIdx = -1;
  m.parts.forEach((p, i) => p.type === "text" && (lastTextIdx = i));
  let group: ReactNode[] = [];
  let groupKind: string | null = null;
  const flush = () => {
    if (group.length) out.push(<div key={`g${out.length}`} className="my-1 flex flex-wrap gap-1.5">{group}</div>);
    group = [];
    groupKind = null;
  };
  const seenTasks = new Set<ID>();
  m.parts.forEach((p, i) => {
    if (isQuiet(p)) return;
    if (p.type === "task_ref") {
      if (seenTasks.has(p.taskId)) return;
      seenTasks.add(p.taskId);
    }
    const gk = p.type === "attachment" ? "att" : p.type === "task_ref" ? "task" : null;
    if (gk !== groupKind) flush();
    switch (p.type) {
      case "text":
        if (!p.text && !(m.streaming && i === lastTextIdx)) return;
        out.push(
          tone === "user" ? (
            <div key={i} className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">
              {p.text}
            </div>
          ) : (
            <div key={i}>
              <Markdown text={p.text} streaming={m.streaming && i === lastTextIdx} />
            </div>
          ),
        );
        return;
      case "thinking":
        out.push(<ThinkingPart key={i} part={p} streaming={m.streaming && i === m.parts.length - 1} />);
        return;
      case "tool_call":
        out.push(<ToolCallPart key={i} part={p} approval={approvals.get(p.callId)} />);
        return;
      case "diff":
        out.push(<DiffPart key={i} part={p} />);
        return;
      case "link":
        out.push(<LinkPart key={i} part={p} />);
        return;
      case "image":
        out.push(<ImagePart key={i} part={p} />);
        return;
      case "attachment":
        groupKind = "att";
        group.push(<AttachmentPart key={i} part={p} />);
        return;
      case "task_ref":
        groupKind = "task";
        group.push(<TaskRefPart key={i} taskId={p.taskId} />);
        return;
    }
  });
  flush();
  return <>{out}</>;
}

function TypingDots() {
  return (
    <span className="inline-flex items-center gap-1 py-1.5">
      {[0, 1, 2].map((i) => (
        <span key={i} className="chat-pulse-dot h-1.5 w-1.5 rounded-full bg-muted" style={{ animationDelay: `${i * 0.18}s` }} />
      ))}
    </span>
  );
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

function UserMessage({ m, approvals }: { m: Message; approvals: Map<string, ApprovalRequest> }) {
  const text = plainText(m);
  const other = { ...m, parts: m.parts.filter((p) => p.type !== "text") };
  const textOnly = { ...m, parts: m.parts.filter((p) => p.type === "text") };
  return (
    <div className="group flex flex-col items-end gap-1 py-1.5">
      {other.parts.length > 0 && (
        <div className="flex max-w-[82%] flex-col items-end">
          <Parts m={other} approvals={approvals} tone="agent" />
        </div>
      )}
      {text && (
        <div className="max-w-[82%] rounded-xl bg-elev px-3.5 py-2 text-fg">
          <Parts m={textOnly} approvals={approvals} tone="user" />
        </div>
      )}
      <div className="flex h-4 items-center gap-1.5 text-[10.5px] text-faint opacity-0 transition-opacity group-hover:opacity-100">
        {text && <CopyButton text={text} className="py-0" />}
        <span>{fmtTime(m.createdAt)}</span>
      </div>
    </div>
  );
}

function AgentMessage({ m, grouped, approvals }: { m: Message; grouped: boolean; approvals: Map<string, ApprovalRequest> }) {
  const agent = useAgent(m.agentId);
  const accounts = useAccounts();
  const model = agentModel(agent, accounts);
  const usage = fmtUsage(m.usage);
  const text = plainText(m);
  const empty = m.parts.every((p) => isQuiet(p) || ((p.type === "text" || p.type === "thinking") && !p.text));
  return (
    <div className={cn("group flex gap-3", grouped ? "pt-0.5 pb-1" : "pt-3 pb-1")}>
      <div className="w-7 shrink-0">{!grouped && <AgentAvatar avatar={agent?.avatar ?? "🤖"} color={agent?.color ?? "#555"} size={28} />}</div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <div className="mb-0.5 flex h-5 min-w-0 items-center gap-1.5 text-[12px]">
            <span className="font-semibold text-fg">{agent?.name ?? "Agent"}</span>
            {model && (
              <span className="inline-flex items-center gap-1 rounded bg-elev px-1 font-mono text-[10px] text-muted">
                <ModelIcon model={model} size={11} />
                {shortModel(model)}
              </span>
            )}
            {m.toAgentId && (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted">
                → <AgentName agentId={m.toAgentId} />
              </span>
            )}
            <span className="text-[11px] text-faint">{fmtTime(m.createdAt)}</span>
            {m.streaming && <span className="chat-pulse-dot h-1.5 w-1.5 rounded-full bg-accent" />}
            <span className="ml-auto flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
              {usage && <span className="font-mono text-[10.5px] text-faint">{usage}</span>}
              {text && <CopyButton text={text} />}
            </span>
          </div>
        )}
        {grouped && (usage || text) && (
          <div className="relative h-0">
            <span className="absolute -top-0.5 right-0 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
              {usage && <span className="font-mono text-[10.5px] text-faint">{usage}</span>}
              {text && <CopyButton text={text} />}
            </span>
          </div>
        )}
        <Parts m={m} approvals={approvals} tone="agent" />
        {m.streaming && empty && <TypingDots />}
      </div>
    </div>
  );
}

function InternalMessage({ m, approvals }: { m: Message; approvals: Map<string, ApprovalRequest> }) {
  const [open, setOpen] = useState(false);
  const text = plainText(m);
  const firstLine = useMemo(() => text.replace(/\s+/g, " ").slice(0, 220), [text]);
  const tools = m.parts.filter((p) => p.type === "tool_call").length;
  return (
    <div className="py-0.5 pl-10">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] text-muted hover:bg-hover/60"
      >
        {open ? <ChevronDown className="h-3 w-3 shrink-0 text-faint" /> : <ChevronRight className="h-3 w-3 shrink-0 text-faint" />}
        <MessagesSquare className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0">
          <AgentName agentId={m.agentId} fallback={m.role === "user" ? "You" : "System"} />
        </span>
        <span className="shrink-0 text-faint">→</span>
        <span className="shrink-0">{m.toAgentId ? <AgentName agentId={m.toAgentId} /> : <span className="text-muted">team</span>}</span>
        <span className={cn("min-w-0 flex-1 truncate", m.streaming && "chat-shimmer")}>{firstLine ? `: ${firstLine}` : m.streaming ? "…" : ""}</span>
        {tools > 0 && <span className="shrink-0 text-[10.5px] text-faint">{tools} tools</span>}
        <span className="shrink-0 text-[10.5px] text-faint">{fmtTime(m.createdAt)}</span>
      </button>
      {open && (
        <div className="ml-5 border-l border-line pl-3">
          <Parts m={m} approvals={approvals} tone="agent" />
        </div>
      )}
    </div>
  );
}

function SystemMessage({ m }: { m: Message }) {
  const text = plainText(m);
  const isErr = /^(error|lỗi)\b/i.test(text);
  return (
    <div className="flex py-1.5 pl-10">
      <div className={cn("flex max-w-[85%] items-start gap-1.5 text-[12px]", isErr ? "text-err" : "text-muted")}>
        <Info className="mt-[2px] h-3 w-3 shrink-0" />
        <span className="whitespace-pre-wrap break-words">{text || "…"}</span>
      </div>
    </div>
  );
}

export const MessageRow = memo(function MessageRow({ threadId, id, prevId, approvals }: { threadId: ID; id: ID; prevId: ID | null; approvals: Map<string, ApprovalRequest> }) {
  const m = useMessage(threadId, id);
  // grouping: same agent, public, consecutive, within 3 minutes
  const grouped = useChatStore((s) => {
    if (!prevId || !m || m.role !== "agent" || m.visibility !== "public") return false;
    const p = s.threads[threadId]?.byId[prevId];
    return !!p && p.role === "agent" && p.visibility === "public" && p.agentId === m.agentId && p.toAgentId === m.toAgentId && m.createdAt - p.createdAt < 180_000;
  });
  // notes from HipIDE to one agent are not part of the conversation
  if (!m || (m.role === "system" && m.visibility === "internal")) return null;
  let body: ReactNode;
  if (m.visibility === "internal") body = <InternalMessage m={m} approvals={approvals} />;
  else if (m.role === "user") body = <UserMessage m={m} approvals={approvals} />;
  else if (m.role === "system") body = <SystemMessage m={m} />;
  else body = <AgentMessage m={m} grouped={grouped} approvals={approvals} />;
  return (
    <div className={cn("chat-row", !m.streaming && "chat-row-static")} data-mid={m.id}>
      {body}
    </div>
  );
});
