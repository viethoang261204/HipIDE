/**
 * Cross-feature UI actions (navigation, thread creation). Safe to import from any feature.
 */
import type { AgentProfile, ID, RpcParams, Thread, ThreadMode } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore } from "@/stores/data";
import { toast } from "sonner";

/** Navigate to a thread (switching project if needed). */
export function openThread(threadId: ID) {
  const t = dataStore.get().threads[threadId];
  const app = useApp.getState();
  if (t && t.projectId !== app.projectId) app.setProject(t.projectId);
  useApp.getState().setThread(threadId);
}

/** Back to the empty composer; the chat is created when the first message is sent. */
export function startNewChat() {
  useApp.getState().setThread(null);
}

export function enabledAgents(): AgentProfile[] {
  return dataStore.get().agents.filter((a) => a.enabled);
}

/** Default agent for a solo chat: settings.defaultAgentId → first enabled non-orchestrator → first enabled. */
export function defaultSoloAgent(): AgentProfile | undefined {
  const { settings } = dataStore.get();
  const agents = enabledAgents();
  return (
    agents.find((a) => a.id === settings?.defaultAgentId) ??
    agents.find((a) => a.role === "coder") ??
    agents.find((a) => a.role !== "orchestrator") ??
    agents[0]
  );
}

/** Default lead for a team chat: settings.defaultLeadAgentId → orchestrator → planner → first. */
export function defaultLeadAgent(candidates?: AgentProfile[]): AgentProfile | undefined {
  const { settings } = dataStore.get();
  const agents = candidates ?? enabledAgents();
  return (
    agents.find((a) => a.id === settings?.defaultLeadAgentId) ??
    agents.find((a) => a.role === "orchestrator") ??
    agents.find((a) => a.role === "planner") ??
    agents[0]
  );
}

export interface CreateThreadOpts {
  projectId?: ID | null;
  title?: string;
  mode?: ThreadMode;
  participantAgentIds?: ID[];
  leadAgentId?: ID | null;
  /** optional first message sent right after creation */
  firstMessage?: string;
}

/** Create a thread, select it, optionally send a first message. Returns the thread or null on failure (toasts the error). */
export async function createThread(opts: CreateThreadOpts = {}): Promise<Thread | null> {
  const projectId = opts.projectId ?? useApp.getState().projectId;
  if (!projectId) {
    toast.error("Open a project folder first");
    return null;
  }
  const mode = opts.mode ?? "solo";
  let participantAgentIds = opts.participantAgentIds;
  let leadAgentId = opts.leadAgentId;
  if (!participantAgentIds) {
    if (mode === "solo") {
      const a = defaultSoloAgent();
      participantAgentIds = a ? [a.id] : undefined;
    } else {
      participantAgentIds = enabledAgents().map((a) => a.id);
    }
  }
  if (mode === "team" && leadAgentId === undefined) {
    const cands = enabledAgents().filter((a) => participantAgentIds?.includes(a.id));
    leadAgentId = defaultLeadAgent(cands.length ? cands : undefined)?.id ?? null;
  }
  if (mode === "solo" && leadAgentId === undefined) leadAgentId = participantAgentIds?.[0] ?? null;
  try {
    const thread = await rpc("threads.create", {
      projectId,
      title: opts.title?.trim() || undefined,
      mode,
      participantAgentIds,
      leadAgentId,
    });
    dataStore.upsertThread(thread);
    openThread(thread.id);
    if (opts.firstMessage?.trim()) {
      rpc("chat.send", { threadId: thread.id, text: opts.firstMessage.trim() }).catch((e) =>
        toast.error("Could not send message", { description: e instanceof Error ? e.message : String(e) }),
      );
    }
    return thread;
  } catch (e) {
    toast.error("Could not create chat", { description: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

export async function updateThread(id: ID, patch: RpcParams<"threads.update">["patch"]) {
  const prev = dataStore.get().threads[id];
  if (prev) dataStore.upsertThread({ ...prev, ...patch });
  try {
    const t = await rpc("threads.update", { id, patch });
    dataStore.upsertThread(t);
    return t;
  } catch (e) {
    if (prev) dataStore.upsertThread(prev);
    toast.error("Could not update chat", { description: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

export async function removeThread(id: ID) {
  try {
    await rpc("threads.remove", { id });
    dataStore.removeThread(id);
  } catch (e) {
    toast.error("Could not delete chat", { description: e instanceof Error ? e.message : String(e) });
  }
}

export async function openProjectFolder(rootPath: string, name?: string) {
  const p = await rpc("projects.create", { rootPath: rootPath.trim(), name: name?.trim() || undefined });
  dataStore.upsertProject(p);
  useApp.getState().setProject(p.id);
  return p;
}
