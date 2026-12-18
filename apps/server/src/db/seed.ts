/**
 * First-run seeding (default agent team, Playground project) + crash recovery on every start.
 * Idempotent: safe to call on every boot.
 */
import fs from "node:fs";
import path from "node:path";
import type { AppContext } from "../core/context.ts";
import { DEFAULT_TEAM } from "./templates.ts";

const SEED_KEY = "seed.defaultTeam.v1";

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

  // ── 2. default agent team (once) ──
  if (!repos.kv.get<boolean>(SEED_KEY)) {
    const existing = repos.agents.list();
    if (existing.length === 0) {
      const created = DEFAULT_TEAM.map((tpl) =>
        repos.agents.create({ ...tpl, tools: [...tpl.tools], accountId: null, model: null }),
      );
      const lead = created.find((a) => a.role === "orchestrator") ?? created[0] ?? null;
      const coder = created.find((a) => a.role === "coder") ?? created[0] ?? null;
      repos.settings.update({ defaultLeadAgentId: lead?.id ?? null, defaultAgentId: coder?.id ?? null });
      ctx.log.info(`[db] seeded default agent team (${created.length} agents)`);
    }
    repos.kv.set(SEED_KEY, true);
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

  // ── 3. Playground project when there is none ──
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
