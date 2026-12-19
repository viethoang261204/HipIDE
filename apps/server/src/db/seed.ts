/**
 * First-run seeding (Playground project; agents come from members.ts) + crash recovery on every start.
 * Idempotent: safe to call on every boot.
 */
import fs from "node:fs";
import path from "node:path";
import type { AppContext } from "../core/context.ts";

export function seedDefaults(ctx: AppContext): void {
  const { repos, db } = ctx;

  // ── 1. recover from an unclean shutdown ──
  try {
    const now = Date.now();
    db.prepare(
      `UPDATE runs SET status = 'error', error = 'Server restarted', ended_at = COALESCE(ended_at, ?)
       WHERE status IN ('queued', 'running', 'waiting-approval')`,
    ).run(now);
    db.prepare(`UPDATE threads SET status = 'idle' WHERE status IN ('running', 'waiting-approval')`).run();
    db.prepare(`UPDATE messages SET streaming = 0 WHERE streaming = 1`).run();
  } catch (err) {
    ctx.log.error("[db] startup recovery failed", err);
  }

  // keep default agent pointers valid (e.g. after manual deletion)
  {
    const s = repos.settings.get();
    const agents = repos.agents.list();
    const exists = (id: unknown) => typeof id === "string" && agents.some((a) => a.id === id);
    const patch: Record<string, string | null> = {};
    if (s.defaultLeadAgentId && !exists(s.defaultLeadAgentId)) {
      patch.defaultLeadAgentId = (agents.find((a) => a.role === "orchestrator" && a.enabled) ?? null)?.id ?? null;
    }
    if (s.defaultAgentId && !exists(s.defaultAgentId)) {
      patch.defaultAgentId = (agents.find((a) => a.role === "coder" && a.enabled) ?? agents.find((a) => a.enabled) ?? null)?.id ?? null;
    }
    if (Object.keys(patch).length) repos.settings.update(patch);
  }

  // ── 2. Playground project when there is none ──
  if (repos.projects.list().length === 0) {
    const root = path.resolve(ctx.config.dataDir, "workspaces", "playground");
    try {
      fs.mkdirSync(root, { recursive: true });
      repos.projects.create({ name: "Playground", rootPath: root });
      ctx.log.info(`[db] created Playground project at ${root}`);
    } catch (err) {
      ctx.log.error("[db] could not create Playground project", err);
    }
  }
}
