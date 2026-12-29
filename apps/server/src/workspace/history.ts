/**
 * Local file history, like the "File Saved" entries of VS Code's Timeline: every save made through HipIDE
 * keeps a copy under <dataDir>/history/<projectId>/, so a file can be taken back even without git.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ID } from "@hipide/shared";

export interface LocalVersion {
  id: string;
  time: number;
  kind: "save" | "agent" | "disk";
}
type Index = Record<string, LocalVersion[]>;

const MAX_PER_FILE = 50;
const MAX_BYTES = 1024 * 1024;
/** saves this close together count as one (auto save) */
const MERGE_MS = 10_000;
/** never keep extra copies of secrets or of installed packages */
const SKIP = /(^|\/)(\.env[^/]*|id_[a-z0-9]+|[^/]+\.(pem|key|pfx|p12|keystore))$|(^|\/)(node_modules|\.git)\//i;

export class LocalHistory {
  private cache = new Map<ID, Index>();

  constructor(private root: string) {}

  private dir(projectId: ID): string {
    return path.join(this.root, projectId.replace(/[^\w-]/g, "_"));
  }

  private index(projectId: ID): Index {
    let i = this.cache.get(projectId);
    if (!i) {
      i = Object.create(null) as Index;
      try {
        Object.assign(i, JSON.parse(fs.readFileSync(path.join(this.dir(projectId), "index.json"), "utf8")));
      } catch {
        /* nothing kept yet */
      }
      this.cache.set(projectId, i);
    }
    return i;
  }

  private save(projectId: ID): void {
    const file = path.join(this.dir(projectId), "index.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(this.index(projectId)));
    fs.renameSync(file + ".tmp", file);
  }

  /** newest first */
  list(projectId: ID, rel: string): LocalVersion[] {
    return this.index(projectId)[rel] ?? [];
  }

  read(projectId: ID, id: string): string | null {
    if (!/^[\w-]+$/.test(id)) return null;
    try {
      return fs.readFileSync(path.join(this.dir(projectId), id), "utf8");
    } catch {
      return null;
    }
  }

  /** `before` is what the file held until now (null = it is new), `beforeTime` when that was written */
  record(projectId: ID, rel: string, before: string | null, beforeTime: number, after: string, kind: "save" | "agent"): void {
    if (SKIP.test(rel) || before === after || Math.max(before?.length ?? 0, after.length) > MAX_BYTES) return;
    fs.mkdirSync(this.dir(projectId), { recursive: true });
    const index = this.index(projectId);
    const list = (index[rel] ??= []);
    const add = (content: string, time: number, k: LocalVersion["kind"]) => {
      const id = randomUUID();
      fs.writeFileSync(path.join(this.dir(projectId), id), content);
      list.unshift({ id, time, kind: k });
    };
    // edited outside HipIDE since the last save, or never saved here before
    if (before !== null && (!list[0] || this.read(projectId, list[0].id) !== before)) add(before, beforeTime, "disk");
    const last = list[0];
    const now = Date.now();
    if (last && last.kind === kind && now - last.time < MERGE_MS) {
      list.shift();
      this.drop(projectId, last);
    }
    add(after, now, kind);
    for (const old of list.splice(MAX_PER_FILE)) this.drop(projectId, old);
    this.save(projectId);
  }

  private drop(projectId: ID, v: LocalVersion): void {
    fs.rmSync(path.join(this.dir(projectId), v.id), { force: true });
  }

  rename(projectId: ID, from: string, to: string): void {
    const index = this.index(projectId);
    let changed = false;
    for (const p of Object.keys(index)) {
      if (p !== from && !p.startsWith(from + "/")) continue;
      index[to + p.slice(from.length)] = index[p]!;
      delete index[p];
      changed = true;
    }
    if (changed) this.save(projectId);
  }

  forget(projectId: ID): void {
    this.cache.delete(projectId);
    fs.rmSync(this.dir(projectId), { recursive: true, force: true });
  }
}
