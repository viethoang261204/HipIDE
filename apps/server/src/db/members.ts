/**
 * Group-chat members: every connected AI account is one member of the team ("Claude", "ChatGPT", "Gemini"…).
 * Members have no role; who does what is settled in the conversation (see orchestrator/team.ts).
 */
import type { AgentProfile, ID, ProviderAccount, ProviderKind } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import { AGENT_COLORS, DEFAULT_TEAM } from "./templates.ts";

/** accountId → agentId of the member created for it (kept after deletion, so a removed member doesn't come back) */
const MEMBERS_KEY = "members.byAccount";
const ROLES_RETIRED_KEY = "members.rolesRetired.v1";

const BRAND: Record<ProviderKind, { name: string; avatar: string }> = {
  "anthropic-api": { name: "Claude", avatar: "ai:claude" },
  "claude-code": { name: "Claude", avatar: "ai:claude" },
  "openai-compat": { name: "", avatar: "" },
  "codex-cli": { name: "ChatGPT", avatar: "ai:gpt" },
  "gemini-api": { name: "Gemini", avatar: "ai:gemini" },
  "gemini-cli": { name: "Gemini", avatar: "ai:gemini" },
};

function uniqueName(base: string, agents: AgentProfile[]): string {
  const taken = new Set(agents.map((a) => a.name.toLowerCase()));
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} ${i}`;
  return name;
}

/** Create the member of a connected account once. Returns true when one was created. */
function ensureMember(ctx: AppContext, acc: ProviderAccount): boolean {
  const { repos } = ctx;
  if (acc.status !== "connected") return false;
  const members = repos.kv.get<Record<ID, ID>>(MEMBERS_KEY) ?? {};
  if (members[acc.id]) return false;
  const agents = repos.agents.list();
  let agent = agents.find((a) => a.accountId === acc.id);
  const created = !agent;
  if (!agent) {
    const brand = BRAND[acc.kind];
    agent = repos.agents.create({
      name: uniqueName(brand?.name || acc.label || "AI", agents),
      avatar: brand?.avatar || `ai:${acc.defaultModel ?? acc.label}`.slice(0, 64),
      color: AGENT_COLORS[agents.length % AGENT_COLORS.length]!,
      role: "custom",
      description: "",
      systemPrompt: "",
      accountId: acc.id,
      model: null,
      tools: ["*"],
      permissionMode: "auto-edit",
      enabled: true,
    });
  }
  repos.kv.set(MEMBERS_KEY, { ...members, [acc.id]: agent.id });
  return created;
}

/**
 * Older versions seeded six fixed roles (Lead, Coder, …). Once real members exist, switch the untouched
 * ones off (they stay in Settings → Agents) and put the members in their place. Runs once.
 */
function retireRoleAgents(ctx: AppContext): void {
  const { repos } = ctx;
  if (repos.kv.get<boolean>(ROLES_RETIRED_KEY)) return;
  const members = Object.values(repos.kv.get<Record<ID, ID>>(MEMBERS_KEY) ?? {}).filter((id) => repos.agents.get(id)?.enabled);
  if (!members.length) return;
  const retired = new Set(
    repos.agents
      .list()
      .filter((a) => !a.accountId && !a.model && DEFAULT_TEAM.some((t) => t.name === a.name && t.systemPrompt === a.systemPrompt))
      .map((a) => a.id),
  );
  for (const id of retired) repos.agents.update(id, { enabled: false });
  for (const t of repos.threads.list({ includeArchived: true })) {
    if (!t.participantAgentIds.some((id) => retired.has(id))) continue;
    const kept = t.participantAgentIds.filter((id) => !retired.has(id));
    const joining = t.mode === "team" ? members : kept.length ? [] : members.slice(0, 1);
    repos.threads.update(t.id, {
      participantAgentIds: [...new Set([...kept, ...joining])],
      leadAgentId: t.leadAgentId && retired.has(t.leadAgentId) ? null : t.leadAgentId,
      updatedAt: t.updatedAt,
    });
  }
  const s = repos.settings.get();
  repos.settings.update({
    defaultAgentId: s.defaultAgentId && !retired.has(s.defaultAgentId) ? s.defaultAgentId : members[0]!,
    defaultLeadAgentId: null,
  });
  repos.kv.set(ROLES_RETIRED_KEY, true);
  if (retired.size) ctx.log.info(`[db] switched off ${retired.size} built-in role agents; ${members.length} account member(s) take over`);
}

/** Sync members with the connected accounts now and whenever an account changes. */
export function syncMembers(ctx: AppContext): void {
  const { repos, bus } = ctx;
  for (const acc of repos.accounts.list()) ensureMember(ctx, acc);
  retireRoleAgents(ctx);

  bus.on("account.updated", (acc) => {
    try {
      if (!ensureMember(ctx, acc)) return;
      retireRoleAgents(ctx);
      bus.emit("agents.updated", repos.agents.list());
      bus.emit("settings.updated", repos.settings.get());
    } catch (e) {
      ctx.log.warn("[db] could not add a member for the account", e);
    }
  });
  // without its account a member would answer through somebody else's
  bus.on("account.removed", ({ id }) => {
    const agentId = (repos.kv.get<Record<ID, ID>>(MEMBERS_KEY) ?? {})[id];
    if (!agentId || !repos.agents.get(agentId)) return;
    repos.agents.update(agentId, { enabled: false });
    bus.emit("agents.updated", repos.agents.list());
  });
}
