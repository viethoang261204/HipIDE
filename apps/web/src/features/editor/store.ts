/**
 * Editor feature state: open tabs per project (persisted), recent files, buffer status,
 * pending reveal (go-to-line) and UI toggles (quick open, find in files).
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ID } from "@hipide/shared";
import { useApp } from "@/stores/app";

export type TabKind = "file" | "diff" | "version";

export interface EditorTab {
  /** unique: `file:<path>`, `diff:<path>` or `version:<id>:<path>` */
  key: string;
  path: string;
  kind: TabKind;
  /** preview tabs are replaced by the next preview open; shown in italics */
  preview: boolean;
  /** for kind "version": which entry of the timeline */
  version?: { id: string; label: string };
}

export interface EditorPrefs {
  /** null = only for Markdown and plain text */
  wrap: boolean | null;
  minimap: boolean;
  fontSize: number;
}

/** something the menus ask the editor or the file tree to do */
export type EditorCommand = "save" | "saveAll" | "close" | "closeAll" | "split" | "run" | "newFile" | "newFolder";

export interface ProjectTabs {
  tabs: EditorTab[];
  active: string | null;
}

export type BufferStatus = "loading" | "ready" | "error" | "binary" | "image";

export interface BufferState {
  status: BufferStatus;
  error?: string;
  dirty: boolean;
  /** set when the file changed on disk while the buffer was dirty, or was deleted */
  diskChanged?: "modified" | "deleted" | null;
  imageSrc?: string;
  size?: number;
  mtime?: number;
  language: string;
  saving?: boolean;
}

export interface Reveal {
  key: string;
  line: number;
  col?: number;
  endCol?: number;
  nonce: number;
}

export interface CursorInfo {
  line: number;
  col: number;
  selected: number;
  eol: "LF" | "CRLF";
  tabSize: number;
  insertSpaces: boolean;
}

export const tabKey = (kind: TabKind, path: string) => `${kind}:${path}`;
const EMPTY: ProjectTabs = { tabs: [], active: null };
const MAX_RECENT = 20;

interface EditorState {
  projects: Record<ID, ProjectTabs>;
  recent: Record<ID, string[]>;
  buffers: Record<string, BufferState>;
  reveal: Reveal | null;
  cursor: CursorInfo | null;
  quickOpen: boolean;
  searchFocusNonce: number;
  /** folder the search is limited to, set from the file tree */
  searchGlob: string;
  /** file in the right half of a split editor */
  split: Record<ID, string | null>;
  prefs: EditorPrefs;
  command: { id: EditorCommand; nonce: number } | null;
  /** path the explorer asked to open as a preview tab via useApp.openFile (consumed by EditorArea) */
  previewHint: string | null;
  /** "reveal in explorer" request */
  explorerReveal: { path: string; nonce: number } | null;

  open(projectId: ID, path: string, opts?: { kind?: TabKind; preview?: boolean; line?: number; col?: number; endCol?: number; version?: EditorTab["version"] }): void;
  close(projectId: ID, key: string): void;
  closeMany(projectId: ID, keys: string[]): void;
  setActive(projectId: ID, key: string | null): void;
  pin(projectId: ID, key: string): void;
  moveTab(projectId: ID, from: number, to: number): void;
  renamePath(projectId: ID, from: string, to: string): void;
  removePath(projectId: ID, path: string): void;
  setBuffer(path: string, patch: Partial<BufferState>): void;
  dropBuffer(path: string): void;
  clearBuffers(): void;
  setCursor(c: CursorInfo | null): void;
  setQuickOpen(v: boolean): void;
  /** show the Search side bar */
  focusSearch(glob?: string): void;
  setSplit(projectId: ID, path: string | null): void;
  setPrefs(p: Partial<EditorPrefs>): void;
  run(id: EditorCommand): void;
  clearReveal(): void;
  setPreviewHint(path: string | null): void;
  revealInExplorer(path: string): void;
}

function updateProject(s: EditorState, projectId: ID, fn: (p: ProjectTabs) => ProjectTabs) {
  return { projects: { ...s.projects, [projectId]: fn(s.projects[projectId] ?? EMPTY) } };
}

function pickNeighbour(tabs: EditorTab[], removedIdx: number): string | null {
  if (!tabs.length) return null;
  return tabs[Math.min(removedIdx, tabs.length - 1)]?.key ?? null;
}

const isUnder = (p: string, dir: string) => p === dir || p.startsWith(dir + "/");

export const useEditor = create<EditorState>()(
  persist(
    (set) => ({
      projects: {},
      recent: {},
      buffers: {},
      reveal: null,
      cursor: null,
      quickOpen: false,
      searchFocusNonce: 0,
      searchGlob: "",
      split: {},
      prefs: { wrap: null, minimap: true, fontSize: 13 },
      command: null,
      previewHint: null,
      explorerReveal: null,

      open: (projectId, path, opts = {}) =>
        set((s) => {
          const kind = opts.kind ?? "file";
          const key = opts.version ? `version:${opts.version.id}:${path}` : tabKey(kind, path);
          const preview = opts.preview ?? false;
          const cur = s.projects[projectId] ?? EMPTY;
          let tabs = cur.tabs.slice();
          const existing = tabs.findIndex((t) => t.key === key);
          if (existing >= 0) {
            if (!preview && tabs[existing].preview) tabs[existing] = { ...tabs[existing], preview: false };
          } else {
            const tab: EditorTab = { key, path, kind, preview, ...(opts.version && { version: opts.version }) };
            const previewIdx = preview ? tabs.findIndex((t) => t.preview) : -1;
            if (previewIdx >= 0) tabs[previewIdx] = tab;
            else {
              const activeIdx = tabs.findIndex((t) => t.key === cur.active);
              tabs.splice(activeIdx >= 0 ? activeIdx + 1 : tabs.length, 0, tab);
            }
          }
          const recent = [path, ...(s.recent[projectId] ?? []).filter((p) => p !== path)].slice(0, MAX_RECENT);
          return {
            projects: { ...s.projects, [projectId]: { tabs, active: key } },
            recent: { ...s.recent, [projectId]: recent },
            reveal: opts.line ? { key, line: opts.line, col: opts.col, endCol: opts.endCol, nonce: Date.now() + Math.random() } : s.reveal,
          };
        }),

      close: (projectId, key) =>
        set((s) =>
          updateProject(s, projectId, (p) => {
            const idx = p.tabs.findIndex((t) => t.key === key);
            if (idx < 0) return p;
            const tabs = p.tabs.filter((t) => t.key !== key);
            return { tabs, active: p.active === key ? pickNeighbour(tabs, idx) : p.active };
          }),
        ),

      closeMany: (projectId, keys) =>
        set((s) =>
          updateProject(s, projectId, (p) => {
            const drop = new Set(keys);
            const activeIdx = p.tabs.findIndex((t) => t.key === p.active);
            const tabs = p.tabs.filter((t) => !drop.has(t.key));
            const active = p.active && !drop.has(p.active) ? p.active : pickNeighbour(tabs, Math.max(0, activeIdx));
            return { tabs, active };
          }),
        ),

      setActive: (projectId, key) => set((s) => updateProject(s, projectId, (p) => ({ ...p, active: key }))),

      pin: (projectId, key) =>
        set((s) =>
          updateProject(s, projectId, (p) =>
            p.tabs.some((t) => t.key === key && t.preview) ? { ...p, tabs: p.tabs.map((t) => (t.key === key ? { ...t, preview: false } : t)) } : p,
          ),
        ),

      moveTab: (projectId, from, to) =>
        set((s) =>
          updateProject(s, projectId, (p) => {
            const tabs = p.tabs.slice();
            const [t] = tabs.splice(from, 1);
            if (!t) return p;
            tabs.splice(to, 0, t);
            return { ...p, tabs };
          }),
        ),

      renamePath: (projectId, from, to) =>
        set((s) => {
          const map = (p: string) => (isUnder(p, from) ? to + p.slice(from.length) : p);
          const pt = updateProject(s, projectId, (p) => ({
            tabs: p.tabs.map((t) => (isUnder(t.path, from) ? { ...t, path: map(t.path), key: t.version ? `version:${t.version.id}:${map(t.path)}` : tabKey(t.kind, map(t.path)) } : t)),
            active: p.active ? p.active.replace(/^(file|diff|version:[^:]+):(.*)$/, (_m, k: string, rest: string) => `${k}:${map(rest)}`) : null,
          }));
          const half = s.split[projectId];
          return { ...pt, split: { ...s.split, [projectId]: half ? map(half) : null }, recent: { ...s.recent, [projectId]: (s.recent[projectId] ?? []).map(map) } };
        }),

      removePath: (projectId, path) =>
        set((s) => ({
          recent: { ...s.recent, [projectId]: (s.recent[projectId] ?? []).filter((p) => !isUnder(p, path)) },
          split: s.split[projectId] && isUnder(s.split[projectId], path) ? { ...s.split, [projectId]: null } : s.split,
        })),

      setBuffer: (path, patch) =>
        set((s) => {
          const prev = s.buffers[path] ?? { status: "loading", dirty: false, language: "plaintext" };
          const next = { ...prev, ...patch };
          for (const k of Object.keys(patch) as (keyof BufferState)[]) {
            if (prev[k] !== next[k]) return { buffers: { ...s.buffers, [path]: next } };
          }
          return s;
        }),

      dropBuffer: (path) =>
        set((s) => {
          if (!(path in s.buffers)) return s;
          const buffers = { ...s.buffers };
          delete buffers[path];
          return { buffers };
        }),

      clearBuffers: () => set({ buffers: {}, cursor: null }),
      setCursor: (cursor) => set({ cursor }),
      setQuickOpen: (quickOpen) => set({ quickOpen }),
      focusSearch: (glob) => {
        useApp.getState().openSide("search");
        set((s) => ({ searchFocusNonce: s.searchFocusNonce + 1, searchGlob: glob ?? s.searchGlob }));
      },
      setSplit: (projectId, path) => set((s) => ({ split: { ...s.split, [projectId]: path } })),
      setPrefs: (p) => set((s) => ({ prefs: { ...s.prefs, ...p } })),
      run: (id) => set((s) => ({ command: { id, nonce: (s.command?.nonce ?? 0) + 1 } })),
      clearReveal: () => set({ reveal: null }),
      setPreviewHint: (previewHint) => set({ previewHint }),
      revealInExplorer: (path) => set({ explorerReveal: { path, nonce: Date.now() + Math.random() } }),
    }),
    {
      name: "hipide-editor",
      version: 1,
      partialize: (s) => ({ projects: s.projects, recent: s.recent, split: s.split, prefs: s.prefs }),
    },
  ),
);

export function useProjectTabs(projectId: ID | null): ProjectTabs {
  return useEditor((s) => (projectId ? s.projects[projectId] ?? EMPTY : EMPTY));
}
