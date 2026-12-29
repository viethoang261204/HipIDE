/**
 * CRUD RPC handlers for projects, threads, messages and agents.
 * Every mutation emits the matching bus event so all open UIs update live.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHAT_MODES, EFFORTS, type AgentProfile, type AgentRole, type ID, type PermissionMode, type Thread, type ThreadMode } from "@hipide/shared";
import { RpcError, type AppContext } from "../core/context.ts";
import { AGENT_AVATARS, AGENT_COLORS, allTemplates, defaultSystemPrompt } from "./templates.ts";

const THREAD_GET_MESSAGE_LIMIT = 500;
const ROLES: AgentRole[] = ["orchestrator", "planner", "coder", "reviewer", "tester", "researcher", "designer", "custom"];
const PERMISSION_MODES: PermissionMode[] = ["read-only", "ask", "auto-edit", "full-auto"];

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function pathKey(p: string): string {
  let r = path.resolve(p);
  if (r.length > 1 && (r.endsWith("/") || r.endsWith("\\")) && !/^[a-zA-Z]:[\\/]$/.test(r)) r = r.slice(0, -1);
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
}

function str(v: unknown, field: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
  if (v === undefined || v === null) {
    if (opts.required) throw new RpcError("invalid_params", `"${field}" is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new RpcError("invalid_params", `"${field}" must be a string`);
  const s = v.trim();
  if (opts.required && !s) throw new RpcError("invalid_params", `"${field}" must not be empty`);
  if (opts.max && s.length > opts.max) throw new RpcError("invalid_params", `"${field}" is too long (max ${opts.max})`);
  return s;
}

function idList(v: unknown, field: string): ID[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new RpcError("invalid_params", `"${field}" must be an array of ids`);
  }
  return [...new Set(v as string[])];
}

export function registerDbRpc(ctx: AppContext): void {
  const { rpc, repos, bus } = ctx;

  // ── helpers ──
  const requireProject = (id: ID) => {
    const p = repos.projects.get(id);
    if (!p) throw new RpcError("not_found", `Project not found: ${id}`);
    return p;
  };
  const requireThread = (id: ID) => {
    const t = repos.threads.get(id);
    if (!t) throw new RpcError("not_found", `Thread not found: ${id}`);
    return t;
  };
  const requireAgent = (id: ID) => {
    const a = repos.agents.get(id);
    if (!a) throw new RpcError("not_found", `Agent not found: ${id}`);
    return a;
  };
  const existingAgentIds = (ids: ID[]): ID[] => {
    const known = new Set(repos.agents.list().map((a) => a.id));
    return ids.filter((id) => known.has(id));
  };
  const emitAgents = () => bus.emit("agents.updated", repos.agents.list());

  /** solo: exactly the given participants; team: make sure the lead is a participant (first). */
  const normaliseTeam = (mode: ThreadMode, participants: ID[], leadAgentId: ID | null) => {
    if (mode === "team" && leadAgentId && !participants.includes(leadAgentId)) participants = [leadAgentId, ...participants];
    return participants;
  };

  // ───────────── projects ─────────────
  rpc.register("projects.list", () => repos.projects.list());

  rpc.register("projects.create", (params) => {
    const raw = str(params?.rootPath, "rootPath", { required: true })!;
    const rootPath = path.resolve(expandHome(raw));
    const key = pathKey(rootPath);
    const dup = repos.projects.list().find((p) => pathKey(p.rootPath) === key);
    if (dup) return dup;

    try {
      const st = fs.statSync(rootPath, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) throw new RpcError("invalid_path", `Not a folder: ${rootPath}`);
      if (!st) fs.mkdirSync(rootPath, { recursive: true });
    } catch (err) {
      if (err instanceof RpcError) throw err;
      throw new RpcError("invalid_path", `Cannot create folder ${rootPath}: ${(err as Error).message}`);
    }

    const name = str(params?.name, "name", { max: 200 }) || path.basename(rootPath) || rootPath;
    const project = repos.projects.create({ name, rootPath });
    bus.emit("project.updated", project);
    return project;
  });

  rpc.register("projects.remove", (params) => {
    const project = requireProject(params?.id);
    const threads = repos.threads.list({ projectId: project.id, includeArchived: true });
    for (const t of threads) {
      ctx.orchestrator?.stop(t.id).catch(() => {});
    }
    repos.projects.remove(project.id);
    for (const t of threads) bus.emit("thread.removed", { id: t.id });
    bus.emit("project.removed", { id: project.id });
    return { ok: true as const };
  });

  // ───────────── threads ─────────────
  rpc.register("threads.list", (params) =>
    repos.threads.list({ projectId: params?.projectId || undefined, includeArchived: !!params?.includeArchived }),
  );

  rpc.register("threads.get", (params) => {
    const thread = requireThread(params?.id);
    return {
      thread,
      messages: repos.messages.listByThread(thread.id, { limit: THREAD_GET_MESSAGE_LIMIT }),
      tasks: repos.tasks.listByThread(thread.id),
      runs: repos.runs.list({ threadId: thread.id }),
    };
  });

  const chatOptions = (p: Partial<Pick<Thread, "chatMode" | "effort" | "model">>): Partial<Thread> => {
    const out: Partial<Thread> = {};
    if (p.chatMode !== undefined) {
      if (p.chatMode !== null && !CHAT_MODES.includes(p.chatMode)) throw new RpcError("invalid_params", `Unknown chatMode: ${String(p.chatMode)}`);
      out.chatMode = p.chatMode;
    }
    if (p.effort !== undefined) {
      if (p.effort !== null && !EFFORTS.includes(p.effort)) throw new RpcError("invalid_params", `Unknown effort: ${String(p.effort)}`);
      out.effort = p.effort;
    }
    if (p.model !== undefined) out.model = str(p.model, "model", { max: 200 }) || null;
    return out;
  };

  rpc.register("usage.summary", (params) => {
    const days = Number(params?.days);
    let since: number | undefined;
    if (Number.isFinite(days) && days >= 1) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - (Math.floor(days) - 1));
      since = d.getTime();
    }
    return repos.usage.summary({ since, projectId: str(params?.projectId, "projectId") });
  });

  rpc.register("threads.create", (params) => {
    const project = requireProject(str(params?.projectId, "projectId", { required: true })!);
    const mode: ThreadMode = params.mode === "team" ? "team" : "solo";
    if (params.mode !== undefined && params.mode !== "solo" && params.mode !== "team") {
      throw new RpcError("invalid_params", `"mode" must be "solo" or "team"`);
    }
    const own = chatOptions(params);
    const settings = repos.settings.get();
    const agents = repos.agents.list();
    const enabled = agents.filter((a) => a.enabled);

    let participants = idList(params.participantAgentIds, "participantAgentIds");
    if (participants) participants = existingAgentIds(participants);

    let leadAgentId: ID | null = null;
    if (mode === "solo") {
      if (!participants || participants.length === 0) {
        const def =
          (settings.defaultAgentId && enabled.find((a) => a.id === settings.defaultAgentId)) ||
          enabled.find((a) => a.role === "coder") ||
          enabled.find((a) => a.role !== "orchestrator") ||
          enabled[0];
        participants = def ? [def.id] : [];
      }
      leadAgentId = params.leadAgentId !== undefined ? params.leadAgentId : null;
    } else {
      if (!participants || participants.length === 0) participants = enabled.map((a) => a.id);
      if (params.leadAgentId !== undefined) {
        leadAgentId = params.leadAgentId;
      } else {
        const def =
          (settings.defaultLeadAgentId && enabled.find((a) => a.id === settings.defaultLeadAgentId)) ||
          enabled.find((a) => a.role === "orchestrator") ||
          enabled.find((a) => participants!.includes(a.id));
        leadAgentId = def ? def.id : null;
      }
    }
    if (leadAgentId) requireAgent(leadAgentId);
    participants = normaliseTeam(mode, participants, leadAgentId);

    const thread = repos.threads.create({
      projectId: project.id,
      title: str(params.title, "title", { max: 300 }) || "New chat",
      mode,
      participantAgentIds: participants,
      leadAgentId,
      ...own,
      status: "idle",
      archived: false,
      pinned: false,
    });
    bus.emit("thread.updated", thread);
    return thread;
  });

  rpc.register("threads.update", (params) => {
    const cur = requireThread(params?.id);
    const p = params.patch ?? {};
    const patch: Partial<Thread> = chatOptions(p);
    if (p.title !== undefined) patch.title = str(p.title, "title", { required: true, max: 300 });
    if (p.mode !== undefined) {
      if (p.mode !== "solo" && p.mode !== "team") throw new RpcError("invalid_params", `"mode" must be "solo" or "team"`);
      patch.mode = p.mode;
    }
    if (p.participantAgentIds !== undefined) patch.participantAgentIds = existingAgentIds(idList(p.participantAgentIds, "participantAgentIds") ?? []);
    if (p.leadAgentId !== undefined) {
      if (p.leadAgentId !== null) requireAgent(p.leadAgentId);
      patch.leadAgentId = p.leadAgentId;
    }
    if (p.archived !== undefined) patch.archived = !!p.archived;
    if (p.pinned !== undefined) patch.pinned = !!p.pinned;

    const mode = patch.mode ?? cur.mode;
    let lead = patch.leadAgentId !== undefined ? patch.leadAgentId : cur.leadAgentId;
    // switching to team without a lead: pick the default lead
    if (mode === "team" && !lead) {
      const s = repos.settings.get();
      const def = (s.defaultLeadAgentId && repos.agents.get(s.defaultLeadAgentId)) || repos.agents.list().find((a) => a.role === "orchestrator" && a.enabled);
      if (def) {
        lead = def.id;
        patch.leadAgentId = lead;
      }
    }
    const participants = normaliseTeam(mode, patch.participantAgentIds ?? cur.participantAgentIds, lead);
    if (participants !== (patch.participantAgentIds ?? cur.participantAgentIds)) patch.participantAgentIds = participants;

    const thread = repos.threads.update(cur.id, patch);
    bus.emit("thread.updated", thread);
    return thread;
  });

  rpc.register("threads.remove", async (params) => {
    const thread = requireThread(params?.id);
    try {
      await ctx.orchestrator?.stop(thread.id);
    } catch (err) {
      ctx.log.warn(`[db] could not stop runs of thread ${thread.id} before removal`, err);
    }
    repos.threads.remove(thread.id);
    bus.emit("thread.removed", { id: thread.id });
    return { ok: true as const };
  });

  // ───────────── messages ─────────────
  rpc.register("messages.list", (params) => {
    const thread = requireThread(params?.threadId);
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(Math.floor(params.limit), 2000) : undefined;
    const before = typeof params.before === "number" ? params.before : undefined;
    return repos.messages.listByThread(thread.id, { before, limit });
  });

  // ───────────── agents ─────────────
  rpc.register("agents.list", () => repos.agents.list());
  rpc.register("agents.templates", () => allTemplates());

  const sanitiseAgentPatch = (p: Record<string, unknown>, creating: boolean): Partial<AgentProfile> => {
    const out: Partial<AgentProfile> = {};
    if (p.name !== undefined || creating) out.name = str(p.name, "name", { required: true, max: 80 });
    if (p.avatar !== undefined) out.avatar = str(p.avatar, "avatar", { max: 64 }) ?? "";
    if (p.color !== undefined) {
      const c = str(p.color, "color", { max: 32 }) ?? "";
      if (c && !/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c)) throw new RpcError("invalid_params", `"color" must be a hex colour`);
      out.color = c;
    }
    if (p.role !== undefined) {
      if (!ROLES.includes(p.role as AgentRole)) throw new RpcError("invalid_params", `Unknown role: ${String(p.role)}`);
      out.role = p.role as AgentRole;
    }
    if (p.description !== undefined) out.description = typeof p.description === "string" ? p.description : "";
    if (p.systemPrompt !== undefined) out.systemPrompt = typeof p.systemPrompt === "string" ? p.systemPrompt : "";
    if (p.accountId !== undefined) {
      if (p.accountId !== null && (typeof p.accountId !== "string" || !repos.accounts.get(p.accountId))) {
        throw new RpcError("not_found", `Account not found: ${String(p.accountId)}`);
      }
      out.accountId = (p.accountId as string | null) || null;
    }
    if (p.model !== undefined) out.model = typeof p.model === "string" && p.model.trim() ? p.model.trim() : null;
    if (p.tools !== undefined) {
      if (!Array.isArray(p.tools) || p.tools.some((x) => typeof x !== "string")) {
        throw new RpcError("invalid_params", `"tools" must be an array of tool names`);
      }
      out.tools = [...new Set(p.tools as string[])];
    }
    if (p.permissionMode !== undefined) {
      if (!PERMISSION_MODES.includes(p.permissionMode as PermissionMode)) {
        throw new RpcError("invalid_params", `Unknown permissionMode: ${String(p.permissionMode)}`);
      }
      out.permissionMode = p.permissionMode as PermissionMode;
    }
    if (p.enabled !== undefined) out.enabled = !!p.enabled;
    return out;
  };

  rpc.register("agents.create", (params) => {
    const p = sanitiseAgentPatch((params ?? {}) as Record<string, unknown>, true);
    const count = repos.agents.list().length;
    const name = p.name!;
    const agent = repos.agents.create({
      name,
      avatar: p.avatar || AGENT_AVATARS[count % AGENT_AVATARS.length]!,
      color: p.color || AGENT_COLORS[count % AGENT_COLORS.length]!,
      role: p.role ?? "custom",
      description: p.description ?? "",
      systemPrompt: p.systemPrompt?.trim() ? p.systemPrompt : defaultSystemPrompt(name, p.description),
      accountId: p.accountId ?? null,
      model: p.model ?? null,
      tools: p.tools ?? ["*"],
      permissionMode: p.permissionMode ?? "ask",
      enabled: p.enabled ?? true,
    });
    emitAgents();
    return agent;
  });

  rpc.register("agents.update", (params) => {
    const cur = requireAgent(params?.id);
    const patch = sanitiseAgentPatch((params.patch ?? {}) as Record<string, unknown>, false);
    const agent = repos.agents.update(cur.id, patch);
    emitAgents();
    return agent;
  });

  rpc.register("agents.remove", (params) => {
    const agent = requireAgent(params?.id);
    repos.agents.remove(agent.id);

    // detach from threads
    for (const t of repos.threads.list({ includeArchived: true })) {
      if (!t.participantAgentIds.includes(agent.id) && t.leadAgentId !== agent.id) continue;
      const updated = repos.threads.update(t.id, {
        participantAgentIds: t.participantAgentIds.filter((id) => id !== agent.id),
        leadAgentId: t.leadAgentId === agent.id ? null : t.leadAgentId,
        updatedAt: t.updatedAt,
      });
      bus.emit("thread.updated", updated);
    }

    // keep default pointers valid
    const s = repos.settings.get();
    if (s.defaultAgentId === agent.id || s.defaultLeadAgentId === agent.id) {
      const rest = repos.agents.list().filter((a) => a.enabled);
      const patch: Record<string, ID | null> = {};
      if (s.defaultAgentId === agent.id) {
        patch.defaultAgentId = (rest.find((a) => a.role === "coder") ?? rest.find((a) => a.role !== "orchestrator") ?? rest[0])?.id ?? null;
      }
      if (s.defaultLeadAgentId === agent.id) {
        patch.defaultLeadAgentId = rest.find((a) => a.role === "orchestrator")?.id ?? null;
      }
      bus.emit("settings.updated", repos.settings.update(patch));
    }

    emitAgents();
    return { ok: true as const };
  });
}
