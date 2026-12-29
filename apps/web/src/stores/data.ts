/**
 * Shared server-data store (projects, threads, agents, accounts, connectors, settings, runs, approvals).
 * One zustand store, loaded on connect, live-updated from bus events, refetched on reconnect.
 * Every feature imports the hooks below; selectors return stable references.
 */
import { desktop } from "@/app/desktop";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import type { AgentProfile, AgentRun, ApprovalRequest, Connector, ID, Project, ProviderAccount, Settings, Thread } from "@hipide/shared";
import { client, onEvent, onReconnect, rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";

interface DataState {
  loaded: boolean;
  loading: boolean;
  /** last load error per resource (e.g. module not available yet) */
  errors: Record<string, string>;
  projects: Project[];
  threads: Record<ID, Thread>;
  agents: AgentProfile[];
  accounts: ProviderAccount[];
  connectors: Connector[];
  settings: Settings | null;
  runs: Record<ID, AgentRun>;
  approvals: Record<ID, ApprovalRequest>;
}

const initial: DataState = {
  loaded: false,
  loading: false,
  errors: {},
  projects: [],
  threads: {},
  agents: [],
  accounts: [],
  connectors: [],
  settings: null,
  runs: {},
  approvals: {},
};

const useData = create<DataState>()(() => ({ ...initial }));

/** Imperative access + mutation helpers. */
export const dataStore = {
  get: useData.getState,
  set: useData.setState,
  subscribe: useData.subscribe,
  reload: () => loadAll(),
  upsertProject(p: Project) {
    useData.setState((s) => ({ projects: upsertById(s.projects, p) }));
  },
  upsertThread(t: Thread) {
    useData.setState((s) => ({ threads: { ...s.threads, [t.id]: t } }));
  },
  removeThread(id: ID) {
    applyThreadRemoved(id);
  },
  upsertAgent(a: AgentProfile) {
    useData.setState((s) => ({ agents: upsertById(s.agents, a) }));
  },
  upsertAccount(a: ProviderAccount) {
    useData.setState((s) => ({ accounts: upsertById(s.accounts, a) }));
  },
  upsertConnector(c: Connector) {
    useData.setState((s) => ({ connectors: upsertById(s.connectors, c) }));
  },
  upsertRun(r: AgentRun) {
    applyRun(r);
  },
  /** optimistic settings update; reverts on failure */
  async updateSettings(input: Partial<Settings>): Promise<Settings> {
    // picking dark / light / system leaves the colour theme of an extension
    const patch: Partial<Settings> = input.theme && !("colorTheme" in input) ? { ...input, colorTheme: null } : input;
    const prev = useData.getState().settings;
    if (prev) useData.setState({ settings: { ...prev, ...patch } as Settings });
    try {
      const next = await rpc("settings.update", patch);
      useData.setState({ settings: next });
      return next;
    } catch (e) {
      useData.setState({ settings: prev });
      throw e;
    }
  },
  /** fetch recent (incl. finished) runs for a thread into the store */
  loadThreadRuns(threadId: ID) {
    return loadThreadRuns(threadId, true);
  },
};

// ───────────────────────── helpers ─────────────────────────

function upsertById<T extends { id: ID }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function byId<T extends { id: ID }>(list: T[]): Record<ID, T> {
  const out: Record<ID, T> = {};
  for (const x of list) out[x.id] = x;
  return out;
}

const ACTIVE_RUN = new Set(["queued", "running", "waiting-approval"]);
const MAX_FINISHED_RUNS = 300;

function pruneRuns(runs: Record<ID, AgentRun>): Record<ID, AgentRun> {
  const finished = Object.values(runs).filter((r) => !ACTIVE_RUN.has(r.status));
  if (finished.length <= MAX_FINISHED_RUNS) return runs;
  finished.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
  const next = { ...runs };
  for (const r of finished.slice(MAX_FINISHED_RUNS)) delete next[r.id];
  return next;
}

function applyRun(r: AgentRun) {
  useData.setState((s) => ({ runs: pruneRuns({ ...s.runs, [r.id]: r }) }));
}

function applyThreadRemoved(id: ID) {
  useData.setState((s) => {
    if (!s.threads[id]) return s;
    const threads = { ...s.threads };
    delete threads[id];
    const runs = Object.fromEntries(Object.entries(s.runs).filter(([, r]) => r.threadId !== id));
    const approvals = Object.fromEntries(Object.entries(s.approvals).filter(([, a]) => a.threadId !== id));
    return { threads, runs, approvals };
  });
  if (useApp.getState().threadId === id) useApp.getState().setThread(null);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ───────────────────────── loading ─────────────────────────

let loadSeq = 0;

async function loadAll() {
  const seq = ++loadSeq;
  useData.setState({ loading: true });
  const [projects, threads, agents, accounts, connectors, settings, runs, approvals] = await Promise.allSettled([
    rpc("projects.list", {}),
    rpc("threads.list", { includeArchived: false }),
    rpc("agents.list", {}),
    rpc("accounts.list", {}),
    rpc("connectors.list", {}),
    rpc("settings.get", {}),
    rpc("runs.list", { activeOnly: true }),
    rpc("chat.approvals", {}),
  ]);
  if (seq !== loadSeq) return; // superseded by a newer load
  const errors: Record<string, string> = {};
  const patch: Partial<DataState> = { loaded: true, loading: false };
  const s = useData.getState();

  if (projects.status === "fulfilled") patch.projects = projects.value;
  else errors.projects = errMsg(projects.reason);

  if (threads.status === "fulfilled") {
    // keep archived threads we already knew about (e.g. opened explicitly) only if still referenced
    patch.threads = byId(threads.value);
    const cur = useApp.getState().threadId;
    if (cur && !patch.threads[cur] && s.threads[cur]?.archived) patch.threads[cur] = s.threads[cur]!;
  } else errors.threads = errMsg(threads.reason);

  if (agents.status === "fulfilled") patch.agents = agents.value;
  else errors.agents = errMsg(agents.reason);

  if (accounts.status === "fulfilled") patch.accounts = accounts.value;
  else errors.accounts = errMsg(accounts.reason);

  if (connectors.status === "fulfilled") patch.connectors = connectors.value;
  else errors.connectors = errMsg(connectors.reason);

  if (settings.status === "fulfilled") patch.settings = settings.value;
  else errors.settings = errMsg(settings.reason);

  if (runs.status === "fulfilled") {
    // active runs from server replace our view of active runs; keep finished history we already have
    const next: Record<ID, AgentRun> = {};
    for (const r of Object.values(s.runs)) if (!ACTIVE_RUN.has(r.status)) next[r.id] = r;
    for (const r of runs.value) next[r.id] = r;
    patch.runs = next;
  } else errors.runs = errMsg(runs.reason);

  if (approvals.status === "fulfilled") patch.approvals = byId(approvals.value);
  else errors.approvals = errMsg(approvals.reason);

  patch.errors = errors;
  useData.setState(patch);
  if (Object.keys(errors).length) console.warn("[HipIDE] some data failed to load", errors);

  // refresh history for runs of threads we're watching
  for (const id of loadedRunThreads) void loadThreadRuns(id, true);
  reconcileAppSelection();
}

const loadedRunThreads = new Set<ID>();

async function loadThreadRuns(threadId: ID, force = false) {
  if (!force && loadedRunThreads.has(threadId)) return;
  loadedRunThreads.add(threadId);
  try {
    const list = await rpc("runs.list", { threadId });
    useData.setState((s) => {
      const runs = { ...s.runs };
      for (const r of list) runs[r.id] = r;
      return { runs: pruneRuns(runs) };
    });
  } catch {
    loadedRunThreads.delete(threadId);
  }
}

/** keep useApp's selection pointing at things that exist */
function reconcileAppSelection() {
  const { projects, threads, loaded } = useData.getState();
  if (!loaded) return;
  const app = useApp.getState();
  if (app.projectId && !projects.some((p) => p.id === app.projectId)) {
    app.setProject(projects[0]?.id ?? null);
  } else if (!app.projectId && projects[0]) {
    app.setProject(projects[0].id);
  }
  const a2 = useApp.getState();
  if (a2.threadId) {
    const t = threads[a2.threadId];
    if (!t) {
      // might be archived: try to fetch it before dropping the selection
      const id = a2.threadId;
      rpc("threads.get", { id })
        .then((r) => {
          useData.setState((s) => ({ threads: { ...s.threads, [id]: r.thread } }));
        })
        .catch(() => {
          if (useApp.getState().threadId === id) useApp.getState().setThread(null);
        });
    } else if (a2.projectId && t.projectId !== a2.projectId) {
      useApp.setState({ projectId: t.projectId });
    }
  }
}

// ───────────────────────── events ─────────────────────────

let started = false;

function start() {
  if (started) return;
  started = true;

  onReconnect(() => void loadAll());
  if (client.state === "open") void loadAll();

  onEvent("project.updated", (p) => {
    dataStore.upsertProject(p);
    if (!useApp.getState().projectId) useApp.getState().setProject(p.id);
  });
  onEvent("project.removed", ({ id }) => {
    useData.setState((s) => {
      const threads = Object.fromEntries(Object.entries(s.threads).filter(([, t]) => t.projectId !== id));
      return { projects: s.projects.filter((p) => p.id !== id), threads };
    });
    if (useApp.getState().projectId === id) useApp.getState().setProject(useData.getState().projects[0]?.id ?? null);
  });

  onEvent("thread.updated", (t) => {
    if (t.archived && useApp.getState().threadId !== t.id) {
      // archived threads leave the list (unless currently open)
      useData.setState((s) => {
        if (!s.threads[t.id]) return s;
        const threads = { ...s.threads };
        delete threads[t.id];
        return { threads };
      });
      return;
    }
    dataStore.upsertThread(t);
  });
  onEvent("thread.removed", ({ id }) => applyThreadRemoved(id));

  onEvent("agents.updated", (agents) => useData.setState({ agents }));

  onEvent("account.updated", (a) => dataStore.upsertAccount(a));
  onEvent("account.removed", ({ id }) => useData.setState((s) => ({ accounts: s.accounts.filter((a) => a.id !== id) })));

  onEvent("connector.updated", (c) => dataStore.upsertConnector(c));
  onEvent("connector.removed", ({ id }) => useData.setState((s) => ({ connectors: s.connectors.filter((c) => c.id !== id) })));

  onEvent("settings.updated", (settings) => useData.setState({ settings }));

  onEvent("run.updated", (r) => applyRun(r));

  onEvent("approval.requested", (a) => useData.setState((s) => ({ approvals: { ...s.approvals, [a.id]: a } })));
  onEvent("approval.resolved", ({ id }) =>
    useData.setState((s) => {
      if (!s.approvals[id]) return s;
      const approvals = { ...s.approvals };
      delete approvals[id];
      return { approvals };
    }),
  );

  // theme
  applyTheme(readCachedTheme());
  useData.subscribe((s, prev) => {
    if (s.settings?.theme !== prev.settings?.theme && s.settings?.theme) applyTheme(s.settings.theme);
  });
  window.matchMedia?.("(prefers-color-scheme: light)").addEventListener?.("change", () => {
    const t = useData.getState().settings?.theme ?? readCachedTheme();
    if (t === "system" && !useData.getState().settings?.colorTheme) applyTheme("system");
  });
}

// ───────────────────────── theme ─────────────────────────

const THEME_KEY = "hipide-theme";

function readCachedTheme(): Settings["theme"] {
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (t === "dark" || t === "light" || t === "system") return t;
  } catch {
    /* ignore */
  }
  return "dark";
}

export function resolveTheme(theme: Settings["theme"]): "dark" | "light" {
  if (theme === "system") return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  return theme;
}

/** remember: false for the type of an extension's colour theme, which is not the user's dark/light choice */
export function applyTheme(theme: Settings["theme"], remember = true) {
  const resolved = resolveTheme(theme);
  const html = document.documentElement;
  html.classList.toggle("dark", resolved === "dark");
  html.classList.toggle("light", resolved === "light");
  html.style.colorScheme = resolved;
  // next frame: reading a colour now would restyle the whole page once more before Monaco has changed its own colours
  if (desktop()) {
    requestAnimationFrame(() => {
      const css = getComputedStyle(html);
      void desktop()?.setTitleBarTheme({ color: css.getPropertyValue("--color-panel").trim(), symbolColor: css.getPropertyValue("--color-muted").trim() });
    });
  }
  if (!remember) return;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* ignore */
  }
}

start();

// ───────────────────────── hooks ─────────────────────────

export function useDataLoaded(): boolean {
  return useData((s) => s.loaded);
}

export function useDataErrors(): Record<string, string> {
  return useData((s) => s.errors);
}

export function useProjects(): Project[] {
  return useData((s) => s.projects);
}

export function useProject(id: ID | null): Project | undefined {
  return useData((s) => (id ? s.projects.find((p) => p.id === id) : undefined));
}

export function sortThreads(list: Thread[]): Thread[] {
  return list.sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1));
}

/** threads of a project (all projects when projectId is null), sorted pinned → updatedAt desc; archived excluded unless open */
export function useThreads(projectId: ID | null): Thread[] {
  const threads = useData((s) => s.threads);
  return useMemo(
    () => sortThreads(Object.values(threads).filter((t) => (projectId ? t.projectId === projectId : true) && !t.archived)),
    [threads, projectId],
  );
}

export function useThread(id: ID | null): Thread | undefined {
  return useData((s) => (id ? s.threads[id] : undefined));
}

export function useAgents(): AgentProfile[] {
  return useData((s) => s.agents);
}

export function useAgent(id: ID | null): AgentProfile | undefined {
  return useData((s) => (id ? s.agents.find((a) => a.id === id) : undefined));
}

export function useAccounts(): ProviderAccount[] {
  return useData((s) => s.accounts);
}

export function useConnectors(): Connector[] {
  return useData((s) => s.connectors);
}

export function useSettings(): Settings | null {
  return useData((s) => s.settings);
}

/**
 * Runs, newest first. `undefined` = all runs, `null` = none, id = runs of that thread
 * (also fetches that thread's recent finished runs once).
 */
export function useRuns(threadId?: ID | null): AgentRun[] {
  const runs = useData((s) => s.runs);
  useEffect(() => {
    if (threadId) void loadThreadRuns(threadId);
  }, [threadId]);
  return useMemo(() => {
    if (threadId === null) return EMPTY_RUNS;
    const list = Object.values(runs).filter((r) => (threadId ? r.threadId === threadId : true));
    return list.sort((a, b) => b.startedAt - a.startedAt);
  }, [runs, threadId]);
}

/** Pending approvals, oldest first. `undefined` = all, `null` = none. */
export function useApprovals(threadId?: ID | null): ApprovalRequest[] {
  const approvals = useData((s) => s.approvals);
  return useMemo(() => {
    if (threadId === null) return EMPTY_APPROVALS;
    const list = Object.values(approvals).filter((a) => (threadId ? a.threadId === threadId : true));
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }, [approvals, threadId]);
}

const EMPTY_RUNS: AgentRun[] = [];
const EMPTY_APPROVALS: ApprovalRequest[] = [];

/** Generic selector into the data store (use with care: return stable values). */
export const useDataStore = useData;
