/**
 * Chat feature store.
 *  - useChatStore: per-thread message/task cache, live-updated from bus events.
 *    message.delta events are queued and applied once per animation frame so a fast
 *    token stream only re-renders the single message row that changed.
 *  - useChatPrefs: persisted per-thread drafts + local "clear view" markers.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ContentPart, ID, Message, Millis, RpcEvents, Task, Thread } from "@hipide/shared";
import { onEvent, onReconnect, rpc } from "@/lib/rpc";

export const PAGE_SIZE = 60;

export interface ThreadData {
  thread?: Thread;
  /** message ids sorted by createdAt asc */
  ids: ID[];
  byId: Record<ID, Message>;
  tasks: Record<ID, Task>;
  status: "loading" | "ready" | "error";
  error?: string;
  hasMore: boolean;
  loadingMore: boolean;
}

interface ChatState {
  threads: Record<ID, ThreadData>;
  load(threadId: ID): Promise<void>;
  loadMore(threadId: ID): Promise<void>;
  upsertMessage(m: Message): void;
  upsertTask(t: Task): void;
  setThread(t: Thread): void;
  removeThread(id: ID): void;
}

function emptyThread(): ThreadData {
  return { ids: [], byId: {}, tasks: {}, status: "loading", hasMore: false, loadingMore: false };
}

function sortIds(byId: Record<ID, Message>, ids: ID[]): ID[] {
  return ids.sort((a, b) => byId[a]!.createdAt - byId[b]!.createdAt || (a < b ? -1 : a > b ? 1 : 0));
}

function insertId(td: ThreadData, m: Message): ID[] {
  if (td.byId[m.id]) return td.ids;
  const ids = td.ids.slice();
  const last = ids.length ? td.byId[ids[ids.length - 1]!] : undefined;
  ids.push(m.id);
  if (last && last.createdAt > m.createdAt) {
    const byId = { ...td.byId, [m.id]: m };
    return sortIds(byId, ids);
  }
  return ids;
}

const loadSeq = new Map<ID, number>();

export const useChatStore = create<ChatState>()((set, get) => ({
  threads: {},

  async load(threadId) {
    ensureSubscribed();
    const seq = (loadSeq.get(threadId) ?? 0) + 1;
    loadSeq.set(threadId, seq);
    set((s) => {
      const prev = s.threads[threadId];
      return { threads: { ...s.threads, [threadId]: prev ? { ...prev, status: prev.ids.length ? prev.status : "loading", error: undefined } : emptyThread() } };
    });
    try {
      const res = await rpc("threads.get", { id: threadId });
      if (loadSeq.get(threadId) !== seq) return;
      set((s) => {
        const prev = s.threads[threadId] ?? emptyThread();
        const byId: Record<ID, Message> = {};
        for (const m of res.messages) byId[m.id] = m;
        // keep live versions of messages that arrived via events while loading (newer state)
        for (const id of prev.ids) {
          const live = prev.byId[id];
          if (live && !byId[id]) byId[id] = live;
        }
        const tasks: Record<ID, Task> = {};
        for (const t of res.tasks) tasks[t.id] = t;
        const ids = sortIds(byId, Object.keys(byId));
        return {
          threads: {
            ...s.threads,
            [threadId]: {
              ...prev,
              thread: res.thread,
              byId,
              ids,
              tasks,
              status: "ready",
              error: undefined,
              hasMore: res.messages.length >= PAGE_SIZE,
            },
          },
        };
      });
    } catch (e) {
      if (loadSeq.get(threadId) !== seq) return;
      set((s) => ({
        threads: { ...s.threads, [threadId]: { ...(s.threads[threadId] ?? emptyThread()), status: "error", error: (e as Error).message } },
      }));
    }
  },

  async loadMore(threadId) {
    const td = get().threads[threadId];
    if (!td || td.loadingMore || !td.hasMore) return;
    const oldest = td.ids.length ? td.byId[td.ids[0]!] : undefined;
    set((s) => ({ threads: { ...s.threads, [threadId]: { ...s.threads[threadId]!, loadingMore: true } } }));
    try {
      const older = await rpc("messages.list", { threadId, before: oldest?.createdAt, limit: PAGE_SIZE });
      set((s) => {
        const cur = s.threads[threadId];
        if (!cur) return s;
        const byId = { ...cur.byId };
        let added = 0;
        for (const m of older) if (!byId[m.id]) (byId[m.id] = m), added++;
        return {
          threads: {
            ...s.threads,
            [threadId]: { ...cur, byId, ids: sortIds(byId, Object.keys(byId)), loadingMore: false, hasMore: older.length >= PAGE_SIZE && added > 0 },
          },
        };
      });
    } catch {
      set((s) => ({ threads: { ...s.threads, [threadId]: { ...s.threads[threadId]!, loadingMore: false } } }));
    }
  },

  upsertMessage(m) {
    const td = get().threads[m.threadId];
    if (!td) return;
    pendingDeltas.delete(m.id); // full snapshot supersedes any queued deltas received before it
    set((s) => {
      const cur = s.threads[m.threadId]!;
      const ids = insertId(cur, m);
      return { threads: { ...s.threads, [m.threadId]: { ...cur, ids, byId: { ...cur.byId, [m.id]: m } } } };
    });
  },

  upsertTask(t) {
    if (!get().threads[t.threadId]) return;
    set((s) => {
      const cur = s.threads[t.threadId]!;
      return { threads: { ...s.threads, [t.threadId]: { ...cur, tasks: { ...cur.tasks, [t.id]: t } } } };
    });
  },

  setThread(t) {
    if (!get().threads[t.id]) return;
    set((s) => ({ threads: { ...s.threads, [t.id]: { ...s.threads[t.id]!, thread: t } } }));
  },

  removeThread(id) {
    set((s) => {
      const next = { ...s.threads };
      delete next[id];
      return { threads: next };
    });
  },
}));

// ───────────── delta batching ─────────────

type Delta = RpcEvents["message.delta"];
const pendingDeltas = new Map<ID, Delta[]>();
let flushScheduled = false;

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    flushScheduled = false;
    flushDeltas();
  };
  requestAnimationFrame(run);
  setTimeout(run, 120); // rAF is paused in background tabs
}

function applyDeltasToParts(parts: ContentPart[], deltas: Delta[]): ContentPart[] | null {
  let next: ContentPart[] | null = null;
  for (const d of deltas) {
    const src = (next ?? parts)[d.partIndex];
    if (!src) continue; // out of range: ignored, next message.updated repairs
    let updated: ContentPart | null = null;
    if ((src.type === "text" || src.type === "thinking") && d.kind !== "tool_output") updated = { ...src, text: src.text + d.delta };
    else if (src.type === "tool_call" && d.kind === "tool_output") updated = { ...src, output: (src.output ?? "") + d.delta };
    if (!updated) continue;
    if (!next) next = parts.slice();
    next[d.partIndex] = updated;
  }
  return next;
}

function flushDeltas() {
  if (!pendingDeltas.size) return;
  const batch = new Map(pendingDeltas);
  pendingDeltas.clear();
  useChatStore.setState((s) => {
    const threads = { ...s.threads };
    let changed = false;
    for (const [msgId, deltas] of batch) {
      const threadId = deltas[0]!.threadId;
      const td = threads[threadId];
      const msg = td?.byId[msgId];
      if (!td || !msg) continue;
      const parts = applyDeltasToParts(msg.parts, deltas);
      if (!parts) continue;
      threads[threadId] = { ...td, byId: { ...td.byId, [msgId]: { ...msg, parts } } };
      changed = true;
    }
    return changed ? { threads } : s;
  });
}

// ───────────── event wiring (once, global) ─────────────

let subscribed = false;
export function ensureSubscribed() {
  if (subscribed) return;
  subscribed = true;
  const st = () => useChatStore.getState();
  onEvent("message.created", (m) => st().upsertMessage(m));
  onEvent("message.updated", (m) => st().upsertMessage(m));
  onEvent("message.delta", (d) => {
    if (!st().threads[d.threadId]) return;
    const list = pendingDeltas.get(d.messageId);
    if (list) list.push(d);
    else pendingDeltas.set(d.messageId, [d]);
    scheduleFlush();
  });
  onEvent("thread.updated", (t) => st().setThread(t));
  onEvent("thread.removed", ({ id }) => st().removeThread(id));
  onEvent("task.updated", (t) => st().upsertTask(t));
  onReconnect(() => {
    for (const id of Object.keys(st().threads)) void st().load(id);
  });
}

// ───────────── selectors ─────────────

export function useThreadData(threadId: ID): ThreadData | undefined {
  return useChatStore((s) => s.threads[threadId]);
}
export function useMessage(threadId: ID, id: ID): Message | undefined {
  return useChatStore((s) => s.threads[threadId]?.byId[id]);
}
export function useTask(threadId: ID, id: ID): Task | undefined {
  return useChatStore((s) => s.threads[threadId]?.tasks[id]);
}

// ───────────── persisted prefs: drafts, cleared view ─────────────

interface PrefsState {
  drafts: Record<ID, string>;
  clearedAt: Record<ID, Millis>;
  /** team threads: who answers – "lead" | "all" | agentId */
  target: Record<ID, string>;
  setDraft(threadId: ID, text: string): void;
  clearView(threadId: ID, at: Millis | null): void;
  setTarget(threadId: ID, target: string): void;
}

export const useChatPrefs = create<PrefsState>()(
  persist(
    (set) => ({
      drafts: {},
      clearedAt: {},
      target: {},
      setDraft: (threadId, text) =>
        set((s) => {
          const drafts = { ...s.drafts };
          if (text) drafts[threadId] = text;
          else delete drafts[threadId];
          return { drafts };
        }),
      clearView: (threadId, at) =>
        set((s) => {
          const clearedAt = { ...s.clearedAt };
          if (at == null) delete clearedAt[threadId];
          else clearedAt[threadId] = at;
          return { clearedAt };
        }),
      setTarget: (threadId, target) => set((s) => ({ target: { ...s.target, [threadId]: target } })),
    }),
    { name: "hipide-chat-prefs" },
  ),
);
