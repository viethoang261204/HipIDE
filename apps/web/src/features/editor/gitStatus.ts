/** Lightweight git status cache for the explorer / tabs colouring. */
import { useEffect } from "react";
import { create } from "zustand";
import type { GitFileStatus, ID } from "@hipide/shared";
import { onEvent, onReconnect, rpc } from "@/lib/rpc";

export type GitKind = "modified" | "added" | "untracked" | "deleted" | "renamed" | "conflict";

interface GitState {
  projectId: ID | null;
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: Record<string, GitKind>;
  /** dir path → strongest kind among descendants */
  dirs: Record<string, GitKind>;
}

export const useGitStatusStore = create<GitState>(() => ({ projectId: null, isRepo: false, branch: null, ahead: 0, behind: 0, files: {}, dirs: {} }));

export function classify(f: GitFileStatus): GitKind | null {
  const x = f.index.trim();
  const y = f.workingDir.trim();
  const both = x + y;
  if (!both) return null;
  if (x === "U" || y === "U" || both === "AA" || both === "DD") return "conflict";
  if (both.includes("?")) return "untracked";
  if (y === "D" || (x === "D" && !y)) return "deleted";
  if (x === "A") return "added";
  if (x === "R" || x === "C") return "renamed";
  return "modified";
}

const RANK: Record<GitKind, number> = { conflict: 5, modified: 4, renamed: 3, deleted: 3, added: 2, untracked: 1 };

export const GIT_COLOR: Record<GitKind, string> = {
  modified: "text-warn",
  renamed: "text-warn",
  added: "text-ok",
  untracked: "text-ok",
  deleted: "text-err",
  conflict: "text-err",
};

export const GIT_LETTER: Record<GitKind, string> = {
  modified: "M",
  renamed: "R",
  added: "A",
  untracked: "U",
  deleted: "D",
  conflict: "!",
};

const timers = new Map<ID, ReturnType<typeof setTimeout>>();
let seq = 0;

export async function refreshGitStatus(projectId: ID) {
  const my = ++seq;
  try {
    const st = await rpc("git.status", { projectId });
    if (my !== seq) return; // a newer request is in flight; let it win
    const files: Record<string, GitKind> = {};
    const dirs: Record<string, GitKind> = {};
    for (const f of st.files) {
      const k = classify(f);
      if (!k) continue;
      const p = f.path.replace(/\\/g, "/").replace(/\/$/, "");
      files[p] = k;
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join("/");
        if (!dirs[d] || RANK[k] > RANK[dirs[d]]) dirs[d] = k;
      }
    }
    useGitStatusStore.setState({ projectId, isRepo: st.isRepo, branch: st.branch, ahead: st.ahead, behind: st.behind, files, dirs });
  } catch {
    if (my !== seq) return;
    useGitStatusStore.setState({ projectId, isRepo: false, branch: null, ahead: 0, behind: 0, files: {}, dirs: {} });
  }
}

export function scheduleGitRefresh(projectId: ID, delay = 250) {
  clearTimeout(timers.get(projectId));
  timers.set(
    projectId,
    setTimeout(() => {
      timers.delete(projectId);
      void refreshGitStatus(projectId);
    }, delay),
  );
}

/** Keep the git status cache in sync for a project (mount anywhere; multiple mounts are fine). */
export function useGitStatusSync(projectId: ID | null) {
  useEffect(() => {
    if (!projectId) {
      useGitStatusStore.setState({ projectId: null, isRepo: false, branch: null, ahead: 0, behind: 0, files: {}, dirs: {} });
      return;
    }
    if (useGitStatusStore.getState().projectId !== projectId) {
      useGitStatusStore.setState({ projectId, isRepo: false, branch: null, ahead: 0, behind: 0, files: {}, dirs: {} });
    }
    scheduleGitRefresh(projectId, 0);
    const offs = [
      onEvent("git.changed", (d) => d.projectId === projectId && scheduleGitRefresh(projectId)),
      onEvent("fs.changed", (d) => d.projectId === projectId && scheduleGitRefresh(projectId, 600)),
      onReconnect(() => scheduleGitRefresh(projectId)),
    ];
    return () => offs.forEach((f) => f());
  }, [projectId]);
}

export function useGitKind(path: string, dir = false): GitKind | undefined {
  return useGitStatusStore((s) => (dir ? s.dirs[path] : s.files[path]));
}
