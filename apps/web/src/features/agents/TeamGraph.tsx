import { memo, useEffect, useMemo, useState } from "react";
import { Background, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { AgentProfile, AgentRun, ID, Message, Task } from "@hipide/shared";
import { AgentAvatar, cn } from "@/components/ui";
import { onReconnect, rpc, useEvent } from "@/lib/rpc";
import { useAgents, useRuns, useThread } from "@/stores/data";
import { useTasks } from "@/features/tasks/useTasks";
import { isActiveRun } from "./constants";

const USER = "__user__";

type AgentNodeData = {
  agent: AgentProfile | null;
  lead: boolean;
  run?: AgentRun;
  taskCount: number;
};
type AgentNode = Node<AgentNodeData, "agent">;

const SIDES = [
  { id: "t", pos: Position.Top },
  { id: "b", pos: Position.Bottom },
  { id: "l", pos: Position.Left },
  { id: "r", pos: Position.Right },
];

const AgentNodeView = memo(function AgentNodeView({ data }: NodeProps<AgentNode>) {
  const { agent, lead, run, taskCount } = data;
  const active = run && isActiveRun(run);
  const waiting = run?.status === "waiting-approval";
  const hidden = "!h-1 !w-1 !min-w-0 !border-0 !bg-transparent !opacity-0";
  return (
    <div
      className={cn(
        "flex w-[132px] items-center gap-1.5 rounded-lg border bg-panel px-2 py-1.5 shadow-lg transition-colors",
        active ? (waiting ? "border-warn/70" : "border-accent/70") : run?.status === "error" ? "border-err/60" : "border-line",
      )}
      style={active && !waiting ? { boxShadow: `0 0 0 3px ${agent?.color ?? "#7c5cff"}33` } : undefined}
    >
      {SIDES.map((s) => (
        <Handle key={`s${s.id}`} id={`s-${s.id}`} type="source" position={s.pos} className={hidden} isConnectable={false} />
      ))}
      {SIDES.map((s) => (
        <Handle key={`t${s.id}`} id={`t-${s.id}`} type="target" position={s.pos} className={hidden} isConnectable={false} />
      ))}
      <div className="relative">
        {agent ? <AgentAvatar avatar={agent.avatar} color={agent.color} size={22} /> : <AgentAvatar avatar="🙂" color="#3b4253" size={22} />}
        {active && <span className={cn("absolute -bottom-0.5 -right-0.5 h-2 w-2 animate-pulse rounded-full ring-2 ring-panel", waiting ? "bg-warn" : "bg-ok")} />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1 truncate text-[11px] font-semibold text-fg">
          <span className="truncate">{agent?.name ?? "You"}</span>
          {lead && <span className="text-[9px] text-warn">★</span>}
        </div>
        <div className="truncate text-[9.5px] text-muted">
          {active ? run?.activity || (waiting ? "waiting approval" : "running…") : agent ? `${taskCount} task${taskCount === 1 ? "" : "s"}` : "user"}
        </div>
      </div>
    </div>
  );
});

const nodeTypes = { agent: AgentNodeView };

function useInternalMessages(threadId: ID | null) {
  const [msgs, setMsgs] = useState<Message[]>([]);
  useEffect(() => {
    if (!threadId) return setMsgs([]);
    let alive = true;
    const load = () =>
      rpc("messages.list", { threadId, limit: 500 })
        .then((m) => alive && setMsgs(m.filter((x) => x.agentId && x.toAgentId)))
        .catch(() => {});
    load();
    const off = onReconnect(load);
    return () => {
      alive = false;
      off();
    };
  }, [threadId]);
  useEvent("message.created", (m) => {
    if (m.threadId === threadId && m.agentId && m.toAgentId) setMsgs((cur) => (cur.some((x) => x.id === m.id) ? cur : [...cur, m]));
  });
  return msgs;
}

function pickSides(a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dy) >= Math.abs(dx) * 0.6) return dy > 0 ? ["s-b", "t-t"] : ["s-t", "t-b"];
  return dx > 0 ? ["s-r", "t-l"] : ["s-l", "t-r"];
}

export function TeamGraph({ threadId, height = 260, tasks: tasksProp }: { threadId: ID | null; height?: number; tasks?: Task[] }) {
  const thread = useThread(threadId);
  const agents = useAgents() ?? [];
  const runs = useRuns(threadId) ?? [];
  const own = useTasks(tasksProp ? null : threadId);
  const tasks = tasksProp ?? own.tasks;
  const messages = useInternalMessages(threadId);

  const { nodes, edges } = useMemo(() => {
    const agentMap = new Map(agents.map((a) => [a.id, a]));
    const ids = new Set<ID>(thread?.participantAgentIds ?? []);
    if (thread?.leadAgentId) ids.add(thread.leadAgentId);
    for (const t of tasks) {
      if (t.assigneeAgentId) ids.add(t.assigneeAgentId);
      if (t.createdByAgentId) ids.add(t.createdByAgentId);
    }
    for (const m of messages) {
      ids.add(m.agentId!);
      ids.add(m.toAgentId!);
    }
    for (const r of runs) ids.add(r.agentId);
    const leadId = thread?.leadAgentId && ids.has(thread.leadAgentId) ? thread.leadAgentId : null;
    const others = [...ids].filter((id) => id !== leadId && agentMap.has(id));
    const userTasks = tasks.some((t) => !t.createdByAgentId && t.assigneeAgentId);

    // layout: user + lead on top row, teammates on an arc below
    const pos = new Map<string, { x: number; y: number }>();
    const W = Math.max(others.length, 2) * 160;
    if (leadId) pos.set(leadId, { x: W / 2 - 66, y: 0 });
    if (userTasks) pos.set(USER, { x: leadId ? W / 2 - 66 - 200 : W / 2 - 66, y: leadId ? 0 : -10 });
    others.forEach((id, i) => {
      const n = others.length;
      const x = n === 1 ? W / 2 - 66 : (i / (n - 1)) * (W - 132);
      const arc = n > 2 ? Math.sin((i / (n - 1)) * Math.PI) * 40 : 0;
      pos.set(id, { x, y: (leadId || userTasks ? 140 : 0) + arc });
    });

    const latestRun = (id: ID) => {
      const rs = runs.filter((r) => r.agentId === id);
      return rs.find(isActiveRun) ?? rs.sort((a, b) => b.startedAt - a.startedAt)[0];
    };

    const nodes: AgentNode[] = [...pos.entries()].map(([id, p]) => ({
      id,
      type: "agent",
      position: p,
      draggable: true,
      data: {
        agent: id === USER ? null : agentMap.get(id) ?? null,
        lead: id === leadId,
        run: id === USER ? undefined : latestRun(id),
        taskCount: tasks.filter((t) => t.assigneeAgentId === id && t.status !== "cancelled").length,
      },
    }));

    const activeAgents = new Set(runs.filter(isActiveRun).map((r) => r.agentId));
    const agg = new Map<string, { from: string; to: string; kind: "task" | "msg"; n: number; open: number }>();
    for (const t of tasks) {
      if (!t.assigneeAgentId || t.status === "cancelled") continue;
      const from = t.createdByAgentId ?? USER;
      if (from === t.assigneeAgentId || !pos.has(from) || !pos.has(t.assigneeAgentId)) continue;
      const k = `task:${from}>${t.assigneeAgentId}`;
      const e = agg.get(k) ?? { from, to: t.assigneeAgentId, kind: "task" as const, n: 0, open: 0 };
      e.n++;
      if (t.status !== "done" && t.status !== "failed") e.open++;
      agg.set(k, e);
    }
    for (const m of messages) {
      const from = m.agentId!;
      const to = m.toAgentId!;
      if (from === to || !pos.has(from) || !pos.has(to)) continue;
      const k = `msg:${from}>${to}`;
      const e = agg.get(k) ?? { from, to, kind: "msg" as const, n: 0, open: 0 };
      e.n++;
      agg.set(k, e);
    }

    const edges: Edge[] = [...agg.entries()].map(([k, e]) => {
      const [sh, th] = pickSides(pos.get(e.from)!, pos.get(e.to)!);
      const color = e.kind === "task" ? "#7c5cff" : "#22d3ee";
      const live = activeAgents.has(e.from) || activeAgents.has(e.to);
      return {
        id: k,
        source: e.from,
        target: e.to,
        sourceHandle: sh,
        targetHandle: th,
        type: "default",
        animated: live,
        label: e.kind === "task" ? `${e.n} task${e.n > 1 ? "s" : ""}${e.open ? ` · ${e.open} open` : ""}` : `${e.n} msg${e.n > 1 ? "s" : ""}`,
        labelStyle: { fill: "#c9cfdd", fontSize: 9.5 },
        labelBgStyle: { fill: "#11141b", fillOpacity: 0.9 },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 4,
        style: { stroke: color, strokeWidth: live ? 1.8 : 1.2, strokeDasharray: e.kind === "msg" ? "4 3" : undefined, opacity: live ? 1 : 0.65 },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
      };
    });
    return { nodes, edges };
  }, [agents, thread, tasks, messages, runs]);

  // re-fit when the set of nodes changes
  const fitKey = nodes.map((n) => n.id).join("|");

  if (nodes.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-lg border border-dashed border-line text-[11px] text-faint" style={{ height: Math.min(height, 120) }}>
        No agents in this thread yet
      </div>
    );
  }

  return (
    <div className="hipide-team-graph overflow-hidden rounded-lg border border-line bg-bg" style={{ height }}>
      <ReactFlow
        key={fitKey}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.25, maxZoom: 1.1 }}
        minZoom={0.3}
        maxZoom={1.8}
        nodesConnectable={false}
        elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
        style={{ background: "transparent" }}
      >
        <Background color="#262c3a" gap={16} size={1} />
      </ReactFlow>
      <div className="pointer-events-none relative -mt-6 flex gap-3 px-2 pb-1.5 text-[9.5px] text-faint">
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 bg-accent" /> delegation
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0 w-3 border-t border-dashed border-accent-2" /> message
        </span>
      </div>
    </div>
  );
}

export default TeamGraph;
