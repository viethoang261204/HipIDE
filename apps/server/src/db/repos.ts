/**
 * SQLite implementation of the frozen `Repos` contract (see ./types.ts).
 * Synchronous (node:sqlite DatabaseSync), prepared statements cached per SQL string.
 * Repos never emit bus events – callers do.
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { nanoid } from "nanoid";
import type {
  AgentProfile,
  AgentRun,
  Attachment,
  Connector,
  ContentPart,
  ID,
  Message,
  ModelInfo,
  Project,
  ProviderAccount,
  Settings,
  Task,
  Thread,
  Usage,
} from "@hipide/shared";
import type { Repos } from "./types.ts";
import { migrate } from "./schema.ts";

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  defaultAgentId: null,
  defaultLeadAgentId: null,
  maxParallelRuns: 20,
  locale: "vi",
};

export const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting-approval"] as const;

export function newId(): ID {
  return nanoid(12);
}

// ───────────────────────── value helpers ─────────────────────────

type Row = Record<string, unknown>;

const str = (v: unknown): string => (v == null ? "" : String(v));
const strOrNull = (v: unknown): string | null => (v == null ? null : String(v));
const strOrUndef = (v: unknown): string | undefined => (v == null ? undefined : String(v));
const num = (v: unknown): number => (v == null ? 0 : Number(v));
const numOrUndef = (v: unknown): number | undefined => (v == null ? undefined : Number(v));
const bool = (v: unknown): boolean => v === 1 || v === 1n || v === true || v === "1";

function parseJson<T>(v: unknown, fallback: T): T {
  if (v == null || v === "") return fallback;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return fallback;
  }
}
function parseJsonOrUndef<T>(v: unknown): T | undefined {
  if (v == null || v === "") return undefined;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return undefined;
  }
}
/** JSON column value; undefined/null → NULL */
const j = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));
/** nullable text column */
const t = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
const b = (v: unknown): number => (v ? 1 : 0);

/** Drop undefined optional props so objects stay clean when serialised. */
function clean<T extends object>(o: T): T {
  for (const k of Object.keys(o) as Array<keyof T>) if (o[k] === undefined) delete o[k];
  return o;
}

// ───────────────────────── row mappers ─────────────────────────

const toProject = (r: Row): Project => ({
  id: str(r.id),
  name: str(r.name),
  rootPath: str(r.root_path),
  createdAt: num(r.created_at),
});

const toThread = (r: Row): Thread => ({
  id: str(r.id),
  projectId: str(r.project_id),
  title: str(r.title),
  mode: str(r.mode) as Thread["mode"],
  participantAgentIds: parseJson<ID[]>(r.participant_agent_ids, []),
  leadAgentId: strOrNull(r.lead_agent_id),
  chatMode: strOrNull(r.chat_mode) as Thread["chatMode"],
  effort: strOrNull(r.effort) as Thread["effort"],
  model: strOrNull(r.model),
  status: str(r.status) as Thread["status"],
  archived: bool(r.archived),
  pinned: bool(r.pinned),
  createdAt: num(r.created_at),
  updatedAt: num(r.updated_at),
});

const toMessage = (r: Row): Message =>
  clean({
    id: str(r.id),
    threadId: str(r.thread_id),
    role: str(r.role) as Message["role"],
    agentId: strOrNull(r.agent_id),
    toAgentId: strOrNull(r.to_agent_id),
    visibility: (str(r.visibility) || "public") as Message["visibility"],
    parts: parseJson<ContentPart[]>(r.parts, []),
    streaming: bool(r.streaming),
    runId: strOrNull(r.run_id),
    replyToId: strOrNull(r.reply_to_id),
    usage: parseJsonOrUndef<Usage>(r.usage),
    createdAt: num(r.created_at),
  });

const toAgent = (r: Row): AgentProfile => ({
  id: str(r.id),
  name: str(r.name),
  avatar: str(r.avatar),
  color: str(r.color),
  role: str(r.role) as AgentProfile["role"],
  description: str(r.description),
  systemPrompt: str(r.system_prompt),
  accountId: strOrNull(r.account_id),
  model: strOrNull(r.model),
  tools: parseJson<string[]>(r.tools, ["*"]),
  permissionMode: str(r.permission_mode) as AgentProfile["permissionMode"],
  enabled: bool(r.enabled),
  createdAt: num(r.created_at),
  updatedAt: num(r.updated_at),
});

const toTask = (r: Row): Task =>
  clean({
    id: str(r.id),
    threadId: str(r.thread_id),
    parentTaskId: strOrNull(r.parent_task_id),
    title: str(r.title),
    description: str(r.description),
    assigneeAgentId: strOrNull(r.assignee_agent_id),
    createdByAgentId: strOrNull(r.created_by_agent_id),
    status: str(r.status) as Task["status"],
    dependsOn: parseJson<ID[]>(r.depends_on, []),
    result: strOrUndef(r.result),
    order: num(r.ord),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  });

const toRun = (r: Row): AgentRun =>
  clean({
    id: str(r.id),
    threadId: str(r.thread_id),
    agentId: str(r.agent_id),
    taskId: strOrNull(r.task_id),
    status: str(r.status) as AgentRun["status"],
    activity: strOrUndef(r.activity),
    error: strOrUndef(r.error),
    usage: parseJsonOrUndef<Usage>(r.usage),
    accountId: strOrNull(r.account_id),
    model: strOrNull(r.model),
    chatMode: strOrNull(r.chat_mode) as AgentRun["chatMode"],
    startedAt: num(r.started_at),
    endedAt: numOrUndef(r.ended_at),
  });

const toAccount = (r: Row): ProviderAccount =>
  clean({
    id: str(r.id),
    kind: str(r.kind) as ProviderAccount["kind"],
    label: str(r.label),
    authMode: str(r.auth_mode) as ProviderAccount["authMode"],
    baseUrl: strOrUndef(r.base_url),
    hasSecret: bool(r.has_secret),
    email: strOrUndef(r.email),
    options: parseJsonOrUndef<Record<string, string>>(r.options),
    status: (str(r.status) || "unknown") as ProviderAccount["status"],
    statusMessage: strOrUndef(r.status_message),
    models: parseJson<ModelInfo[]>(r.models, []),
    defaultModel: strOrUndef(r.default_model),
    createdAt: num(r.created_at),
  });

const toConnector = (r: Row): Connector =>
  clean({
    id: str(r.id),
    kind: str(r.kind) as Connector["kind"],
    label: str(r.label),
    email: strOrUndef(r.email),
    status: (str(r.status) || "unknown") as Connector["status"],
    statusMessage: strOrUndef(r.status_message),
    scopes: parseJsonOrUndef<string[]>(r.scopes),
    config: parseJsonOrUndef<Record<string, unknown>>(r.config),
    tools: parseJsonOrUndef<string[]>(r.tools),
    enabled: bool(r.enabled),
    createdAt: num(r.created_at),
  });

const toAttachment = (r: Row): Attachment & { path: string } => ({
  id: str(r.id),
  name: str(r.name),
  mime: str(r.mime),
  size: num(r.size),
  path: str(r.path),
  createdAt: num(r.created_at),
});

// ───────────────────────── repos ─────────────────────────

export function createRepos(db: DatabaseSync): Repos {
  migrate(db);

  const cache = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  const all = (sql: string, ...args: SQLInputValue[]): Row[] => stmt(sql).all(...args) as Row[];
  const one = (sql: string, ...args: SQLInputValue[]): Row | undefined => stmt(sql).get(...args) as Row | undefined;
  const run = (sql: string, ...args: SQLInputValue[]) => stmt(sql).run(...args);

  let txDepth = 0;
  const tx = <T>(fn: () => T): T => {
    if (txDepth > 0) return fn();
    db.exec("BEGIN");
    txDepth++;
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    } finally {
      txDepth--;
    }
  };

  const notFound = (what: string, id: ID): Error => new Error(`${what} not found: ${id}`);

  // ── projects ──
  const projects: Repos["projects"] = {
    list: () => all("SELECT * FROM projects ORDER BY created_at ASC, rowid ASC").map(toProject),
    get: (id) => {
      const r = one("SELECT * FROM projects WHERE id = ?", id);
      return r ? toProject(r) : null;
    },
    create: (input) => {
      const p: Project = { id: input.id ?? newId(), name: input.name, rootPath: input.rootPath, createdAt: Date.now() };
      run("INSERT INTO projects (id, name, root_path, created_at) VALUES (?, ?, ?, ?)", p.id, p.name, p.rootPath, p.createdAt);
      return p;
    },
    remove: (id) =>
      tx(() => {
        const threadIds = all("SELECT id FROM threads WHERE project_id = ?", id).map((r) => str(r.id));
        for (const tid of threadIds) threads.remove(tid);
        run("DELETE FROM projects WHERE id = ?", id);
      }),
  };

  // ── threads ──
  const writeThread = (th: Thread) =>
    run(
      `INSERT OR REPLACE INTO threads
        (id, project_id, title, mode, participant_agent_ids, lead_agent_id, status, archived, pinned, created_at, updated_at, chat_mode, effort, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      th.id,
      th.projectId,
      th.title,
      th.mode,
      JSON.stringify(th.participantAgentIds ?? []),
      t(th.leadAgentId),
      th.status,
      b(th.archived),
      b(th.pinned),
      th.createdAt,
      th.updatedAt,
      t(th.chatMode),
      t(th.effort),
      t(th.model),
    );

  const threads: Repos["threads"] = {
    list: (filter = {}) => {
      const where: string[] = [];
      const args: SQLInputValue[] = [];
      if (filter.projectId) {
        where.push("project_id = ?");
        args.push(filter.projectId);
      }
      if (!filter.includeArchived) where.push("archived = 0");
      const sql = `SELECT * FROM threads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY pinned DESC, updated_at DESC, rowid DESC`;
      return all(sql, ...args).map(toThread);
    },
    get: (id) => {
      const r = one("SELECT * FROM threads WHERE id = ?", id);
      return r ? toThread(r) : null;
    },
    create: (input) => {
      const now = Date.now();
      const th: Thread = {
        id: input.id ?? newId(),
        projectId: input.projectId,
        title: input.title,
        mode: input.mode ?? "solo",
        participantAgentIds: [...(input.participantAgentIds ?? [])],
        leadAgentId: input.leadAgentId ?? null,
        chatMode: input.chatMode ?? null,
        effort: input.effort ?? null,
        model: input.model ?? null,
        status: input.status ?? "idle",
        archived: !!input.archived,
        pinned: !!input.pinned,
        createdAt: now,
        updatedAt: now,
      };
      writeThread(th);
      return th;
    },
    update: (id, patch) => {
      const cur = threads.get(id);
      if (!cur) throw notFound("Thread", id);
      const next: Thread = { ...cur, ...patch, id, createdAt: cur.createdAt, updatedAt: patch.updatedAt ?? Date.now() };
      writeThread(next);
      return next;
    },
    remove: (id) =>
      tx(() => {
        run("DELETE FROM messages WHERE thread_id = ?", id);
        run("DELETE FROM tasks WHERE thread_id = ?", id);
        run("DELETE FROM runs WHERE thread_id = ?", id);
        run("DELETE FROM threads WHERE id = ?", id);
      }),
  };

  // ── messages ──
  const writeMessage = (m: Message) =>
    run(
      `INSERT OR REPLACE INTO messages
        (id, thread_id, role, agent_id, to_agent_id, visibility, parts, streaming, run_id, reply_to_id, usage, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      m.id,
      m.threadId,
      m.role,
      t(m.agentId),
      t(m.toAgentId),
      m.visibility ?? "public",
      JSON.stringify(m.parts ?? []),
      b(m.streaming),
      t(m.runId),
      t(m.replyToId),
      j(m.usage),
      m.createdAt,
    );

  const messages: Repos["messages"] = {
    listByThread: (threadId, opts = {}) => {
      const { before, limit } = opts;
      const hasLimit = typeof limit === "number" && limit > 0;
      if (before == null && !hasLimit) {
        return all("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC", threadId).map(toMessage);
      }
      const rows =
        before != null
          ? all(
              "SELECT * FROM messages WHERE thread_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
              threadId,
              before,
              hasLimit ? Math.floor(limit!) : -1,
            )
          : all(
              "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
              threadId,
              Math.floor(limit!),
            );
      return rows.reverse().map(toMessage);
    },
    get: (id) => {
      const r = one("SELECT * FROM messages WHERE id = ?", id);
      return r ? toMessage(r) : null;
    },
    create: (input) => {
      const m: Message = clean({
        id: input.id ?? newId(),
        threadId: input.threadId,
        role: input.role,
        agentId: input.agentId ?? null,
        toAgentId: input.toAgentId ?? null,
        visibility: input.visibility ?? "public",
        parts: input.parts ?? [],
        streaming: !!input.streaming,
        runId: input.runId ?? null,
        replyToId: input.replyToId ?? null,
        usage: input.usage,
        createdAt: Date.now(),
      });
      writeMessage(m);
      return m;
    },
    update: (id, patch) => {
      const cur = messages.get(id);
      if (!cur) throw notFound("Message", id);
      const next: Message = clean({ ...cur, ...patch, id, threadId: cur.threadId, createdAt: cur.createdAt });
      writeMessage(next);
      return next;
    },
  };

  // ── agents ──
  const writeAgent = (a: AgentProfile) =>
    run(
      `INSERT OR REPLACE INTO agents
        (id, name, avatar, color, role, description, system_prompt, account_id, model, tools, permission_mode, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.id,
      a.name,
      a.avatar ?? "",
      a.color ?? "",
      a.role,
      a.description ?? "",
      a.systemPrompt ?? "",
      t(a.accountId),
      t(a.model),
      JSON.stringify(a.tools ?? ["*"]),
      a.permissionMode ?? "ask",
      b(a.enabled),
      a.createdAt,
      a.updatedAt,
    );

  const agents: Repos["agents"] = {
    list: () => all("SELECT * FROM agents ORDER BY created_at ASC, rowid ASC").map(toAgent),
    get: (id) => {
      const r = one("SELECT * FROM agents WHERE id = ?", id);
      return r ? toAgent(r) : null;
    },
    create: (input) => {
      const now = Date.now();
      const a: AgentProfile = {
        id: input.id ?? newId(),
        name: input.name,
        avatar: input.avatar,
        color: input.color,
        role: input.role,
        description: input.description ?? "",
        systemPrompt: input.systemPrompt ?? "",
        accountId: input.accountId ?? null,
        model: input.model ?? null,
        tools: [...(input.tools ?? ["*"])],
        permissionMode: input.permissionMode ?? "ask",
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      };
      writeAgent(a);
      return a;
    },
    update: (id, patch) => {
      const cur = agents.get(id);
      if (!cur) throw notFound("Agent", id);
      const next: AgentProfile = { ...cur, ...patch, id, createdAt: cur.createdAt, updatedAt: patch.updatedAt ?? Date.now() };
      writeAgent(next);
      return next;
    },
    remove: (id) => {
      tx(() => {
        run("DELETE FROM agents WHERE id = ?", id);
        run("DELETE FROM approval_rules WHERE agent_id = ?", id);
      });
    },
  };

  // ── tasks ──
  const writeTask = (k: Task) =>
    run(
      `INSERT OR REPLACE INTO tasks
        (id, thread_id, parent_task_id, title, description, assignee_agent_id, created_by_agent_id, status, depends_on, result, ord, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.threadId,
      t(k.parentTaskId),
      k.title,
      k.description ?? "",
      t(k.assigneeAgentId),
      t(k.createdByAgentId),
      k.status,
      JSON.stringify(k.dependsOn ?? []),
      t(k.result),
      Number.isFinite(k.order) ? k.order : 0,
      k.createdAt,
      k.updatedAt,
    );

  const tasks: Repos["tasks"] = {
    listByThread: (threadId) =>
      all("SELECT * FROM tasks WHERE thread_id = ? ORDER BY ord ASC, created_at ASC, rowid ASC", threadId).map(toTask),
    get: (id) => {
      const r = one("SELECT * FROM tasks WHERE id = ?", id);
      return r ? toTask(r) : null;
    },
    create: (input) => {
      const now = Date.now();
      const k: Task = clean({
        id: input.id ?? newId(),
        threadId: input.threadId,
        parentTaskId: input.parentTaskId ?? null,
        title: input.title,
        description: input.description ?? "",
        assigneeAgentId: input.assigneeAgentId ?? null,
        createdByAgentId: input.createdByAgentId ?? null,
        status: input.status ?? "todo",
        dependsOn: [...(input.dependsOn ?? [])],
        result: input.result,
        order: input.order ?? 0,
        createdAt: now,
        updatedAt: now,
      });
      writeTask(k);
      return k;
    },
    update: (id, patch) => {
      const cur = tasks.get(id);
      if (!cur) throw notFound("Task", id);
      const next: Task = clean({
        ...cur,
        ...patch,
        id,
        threadId: cur.threadId,
        createdAt: cur.createdAt,
        updatedAt: patch.updatedAt ?? Date.now(),
      });
      writeTask(next);
      return next;
    },
  };

  // ── runs ──
  const writeRun = (r: AgentRun) =>
    run(
      `INSERT OR REPLACE INTO runs (id, thread_id, agent_id, task_id, status, activity, error, usage, started_at, ended_at, account_id, model, chat_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.id,
      r.threadId,
      r.agentId,
      t(r.taskId),
      r.status,
      t(r.activity),
      t(r.error),
      j(r.usage),
      r.startedAt,
      r.endedAt ?? null,
      t(r.accountId),
      t(r.model),
      t(r.chatMode),
    );

  const activeIn = `status IN (${ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(", ")})`;
  const runs: Repos["runs"] = {
    list: (filter = {}) => {
      const where: string[] = [];
      const args: SQLInputValue[] = [];
      if (filter.threadId) {
        where.push("thread_id = ?");
        args.push(filter.threadId);
      }
      if (filter.activeOnly) where.push(activeIn);
      const w = where.length ? "WHERE " + where.join(" AND ") : "";
      if (!filter.threadId && !filter.activeOnly) {
        // global history: cap to the most recent runs
        return all(`SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT 1000`).reverse().map(toRun);
      }
      return all(`SELECT * FROM runs ${w} ORDER BY started_at ASC, rowid ASC`, ...args).map(toRun);
    },
    get: (id) => {
      const r = one("SELECT * FROM runs WHERE id = ?", id);
      return r ? toRun(r) : null;
    },
    create: (input) => {
      const r: AgentRun = clean({ ...input, id: input.id ?? newId(), taskId: input.taskId ?? null, startedAt: input.startedAt ?? Date.now() });
      writeRun(r);
      return r;
    },
    update: (id, patch) => {
      const cur = runs.get(id);
      if (!cur) throw notFound("Run", id);
      const next: AgentRun = clean({ ...cur, ...patch, id });
      writeRun(next);
      return next;
    },
  };

  // ── usage ──
  const USAGE_SUMS = `COUNT(*) AS runs, SUM(u.input_tokens) AS input_tokens, SUM(u.cached_tokens) AS cached_tokens,
    SUM(u.output_tokens) AS output_tokens, SUM(u.cost_usd) AS cost_usd`;
  const usageSums = (r: Row) => ({
    runs: num(r.runs),
    inputTokens: num(r.input_tokens),
    cachedTokens: num(r.cached_tokens),
    outputTokens: num(r.output_tokens),
    costUsd: r.cost_usd == null ? null : num(r.cost_usd),
  });
  const usage: Repos["usage"] = {
    record: (r, { thread, agent, account, model }) => {
      const u = r.usage;
      if (!u || !(u.inputTokens || u.outputTokens)) return;
      run(
        `INSERT OR REPLACE INTO usage_log
          (run_id, thread_id, thread_title, project_id, agent_id, agent_name, account_id, account_label, kind, model, input_tokens, cached_tokens, output_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.id, thread.id, thread.title, thread.projectId, agent.id, agent.name, account.id, account.label, account.kind, model,
        u.inputTokens || 0, u.cachedTokens ?? 0, u.outputTokens || 0, u.costUsd ?? null, Date.now(),
      );
    },
    summary: ({ since, projectId }) => {
      const where: string[] = [];
      const args: SQLInputValue[] = [];
      if (since) where.push("u.created_at >= ?"), args.push(since);
      if (projectId) where.push("u.project_id = ?"), args.push(projectId);
      const w = where.length ? "WHERE " + where.join(" AND ") : "";
      const rows = all(
        `SELECT strftime('%Y-%m-%d', u.created_at / 1000, 'unixepoch', 'localtime') AS day, u.account_id, u.kind, u.model, u.agent_id,
                COALESCE(MAX(c.label), MAX(u.account_label)) AS account_label, COALESCE(MAX(a.name), MAX(u.agent_name)) AS agent_name, ${USAGE_SUMS}
         FROM usage_log u LEFT JOIN accounts c ON c.id = u.account_id LEFT JOIN agents a ON a.id = u.agent_id
         ${w} GROUP BY day, u.account_id, u.kind, u.model, u.agent_id ORDER BY day`,
        ...args,
      ).map((r) => ({
        day: str(r.day),
        accountId: strOrNull(r.account_id),
        accountLabel: str(r.account_label),
        kind: strOrNull(r.kind) as ProviderAccount["kind"] | null,
        model: str(r.model),
        agentId: str(r.agent_id),
        agentName: str(r.agent_name),
        ...usageSums(r),
      }));
      const threadRows = all(
        `SELECT u.thread_id, MAX(t.id) AS live_id, COALESCE(MAX(t.title), MAX(u.thread_title)) AS title, MAX(u.created_at) AS last_at, ${USAGE_SUMS}
         FROM usage_log u LEFT JOIN threads t ON t.id = u.thread_id
         ${w} GROUP BY u.thread_id ORDER BY SUM(u.input_tokens + u.output_tokens) DESC LIMIT 30`,
        ...args,
      ).map((r) => ({ threadId: str(r.thread_id), title: str(r.title), exists: r.live_id != null, lastAt: num(r.last_at), ...usageSums(r) }));
      return { rows, threads: threadRows };
    },
  };

  // ── accounts ──
  const writeAccount = (a: ProviderAccount) =>
    run(
      `INSERT OR REPLACE INTO accounts
        (id, kind, label, auth_mode, base_url, has_secret, email, options, status, status_message, models, default_model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.id,
      a.kind,
      a.label,
      a.authMode,
      t(a.baseUrl),
      b(a.hasSecret),
      t(a.email),
      j(a.options),
      a.status ?? "unknown",
      t(a.statusMessage),
      JSON.stringify(a.models ?? []),
      t(a.defaultModel),
      a.createdAt,
    );

  const accounts: Repos["accounts"] = {
    list: () => all("SELECT * FROM accounts ORDER BY created_at ASC, rowid ASC").map(toAccount),
    get: (id) => {
      const r = one("SELECT * FROM accounts WHERE id = ?", id);
      return r ? toAccount(r) : null;
    },
    create: (input) => {
      const a: ProviderAccount = clean({
        ...input,
        id: input.id ?? newId(),
        hasSecret: !!input.hasSecret,
        status: input.status ?? "unknown",
        models: [...(input.models ?? [])],
        createdAt: Date.now(),
      });
      writeAccount(a);
      return a;
    },
    update: (id, patch) => {
      const cur = accounts.get(id);
      if (!cur) throw notFound("Account", id);
      const next: ProviderAccount = clean({ ...cur, ...patch, id, createdAt: cur.createdAt });
      writeAccount(next);
      return next;
    },
    remove: (id) => {
      run("DELETE FROM accounts WHERE id = ?", id);
    },
  };

  // ── connectors ──
  const writeConnector = (c: Connector) =>
    run(
      `INSERT OR REPLACE INTO connectors
        (id, kind, label, email, status, status_message, scopes, config, tools, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.id,
      c.kind,
      c.label,
      t(c.email),
      c.status ?? "unknown",
      t(c.statusMessage),
      j(c.scopes),
      j(c.config),
      j(c.tools),
      b(c.enabled),
      c.createdAt,
    );

  const connectors: Repos["connectors"] = {
    list: () => all("SELECT * FROM connectors ORDER BY created_at ASC, rowid ASC").map(toConnector),
    get: (id) => {
      const r = one("SELECT * FROM connectors WHERE id = ?", id);
      return r ? toConnector(r) : null;
    },
    create: (input) => {
      const c: Connector = clean({
        ...input,
        id: input.id ?? newId(),
        status: input.status ?? "unknown",
        enabled: input.enabled ?? true,
        createdAt: Date.now(),
      });
      writeConnector(c);
      return c;
    },
    update: (id, patch) => {
      const cur = connectors.get(id);
      if (!cur) throw notFound("Connector", id);
      const next: Connector = clean({ ...cur, ...patch, id, createdAt: cur.createdAt });
      writeConnector(next);
      return next;
    },
    remove: (id) => {
      run("DELETE FROM connectors WHERE id = ?", id);
    },
  };

  // ── attachments ──
  const attachments: Repos["attachments"] = {
    get: (id) => {
      const r = one("SELECT * FROM attachments WHERE id = ?", id);
      return r ? toAttachment(r) : null;
    },
    create: (input) => {
      const a = {
        id: input.id ?? newId(),
        name: input.name,
        mime: input.mime,
        size: input.size,
        path: input.path,
        createdAt: Date.now(),
      };
      run(
        "INSERT INTO attachments (id, name, mime, size, path, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        a.id,
        a.name,
        a.mime,
        a.size,
        a.path,
        a.createdAt,
      );
      return a;
    },
  };

  // ── approval rules ──
  const approvalRules: Repos["approvalRules"] = {
    isAllowed: (agentId, tool) =>
      !!one("SELECT 1 AS ok FROM approval_rules WHERE agent_id = ? AND (tool = ? OR tool = '*') LIMIT 1", agentId, tool),
    allow: (agentId, tool) => {
      run("INSERT OR IGNORE INTO approval_rules (agent_id, tool, created_at) VALUES (?, ?, ?)", agentId, tool, Date.now());
    },
  };

  // ── settings ──
  const settings: Repos["settings"] = {
    get: () => {
      const r = one("SELECT data FROM settings WHERE id = 1");
      const stored = r ? parseJson<Partial<Settings>>(r.data, {}) : {};
      return { ...DEFAULT_SETTINGS, ...stored };
    },
    update: (patch) => {
      const next: Settings = { ...settings.get(), ...patch };
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      run("INSERT OR REPLACE INTO settings (id, data) VALUES (1, ?)", JSON.stringify(next));
      return next;
    },
  };

  // ── kv ──
  const kv: Repos["kv"] = {
    get: <T = unknown>(key: string): T | null => {
      const r = one("SELECT value FROM kv WHERE key = ?", key);
      return r ? parseJson<T | null>(r.value, null) : null;
    },
    set: (key, value) => {
      if (value === undefined) {
        run("DELETE FROM kv WHERE key = ?", key);
        return;
      }
      run("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)", key, JSON.stringify(value), Date.now());
    },
    delete: (key) => {
      run("DELETE FROM kv WHERE key = ?", key);
    },
  };

  return { projects, threads, messages, agents, tasks, runs, usage, accounts, connectors, attachments, approvalRules, settings, kv };
}
