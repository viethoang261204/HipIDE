/**
 * Pending tool-approval requests (human in the loop).
 * A request blocks the calling run until the user decides via chat.approve, the run is
 * cancelled (= deny) or the thread is stopped (= deny).
 */
import { randomUUID } from "node:crypto";
import type { ApprovalDecision, ApprovalRequest, ID } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";

export interface ApprovalInput {
  threadId: ID;
  runId: ID;
  agentId: ID;
  callId: string;
  tool: string;
  input: unknown;
  summary: string;
}

interface Pending {
  req: ApprovalRequest;
  resolve: (d: "allow" | "deny") => void;
  cleanup: () => void;
}

export interface ApprovalManager {
  /** ask the user; resolves "allow" (also for allow-always) or "deny". Respects allow-always rules. */
  request(input: ApprovalInput, signal?: AbortSignal): Promise<"allow" | "deny">;
  /** user decision; returns false when the approval is unknown (already resolved) */
  resolve(approvalId: ID, decision: ApprovalDecision): boolean;
  list(threadId?: ID): ApprovalRequest[];
  /** number of pending approvals for a run / thread */
  pendingCount(filter: { runId?: ID; threadId?: ID }): number;
  denyRun(runId: ID): void;
  denyThread(threadId: ID): void;
}

export function createApprovalManager(
  ctx: AppContext,
  hooks: { onChange?: (threadId: ID, runId: ID) => void } = {},
): ApprovalManager {
  const pending = new Map<ID, Pending>();

  const changed = (threadId: ID, runId: ID) => {
    try {
      hooks.onChange?.(threadId, runId);
    } catch (e) {
      ctx.log.warn("approval onChange hook failed", e);
    }
  };

  function finish(id: ID, decision: ApprovalDecision): boolean {
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id);
    p.cleanup();
    if (decision === "allow-always") {
      try {
        ctx.repos.approvalRules.allow(p.req.agentId, p.req.tool);
      } catch (e) {
        ctx.log.warn("failed to store approval rule", e);
      }
    }
    try {
      ctx.bus.emit("approval.resolved", { id, threadId: p.req.threadId, decision });
    } catch (e) {
      ctx.log.warn("emit approval.resolved failed", e);
    }
    p.resolve(decision === "deny" ? "deny" : "allow");
    changed(p.req.threadId, p.req.runId);
    return true;
  }

  return {
    request(input, signal) {
      try {
        if (ctx.repos.approvalRules.isAllowed(input.agentId, input.tool)) return Promise.resolve("allow");
      } catch {
        /* ignore rule lookup failures – fall through to asking */
      }
      if (signal?.aborted) return Promise.resolve("deny");
      const req: ApprovalRequest = {
        id: randomUUID(),
        threadId: input.threadId,
        runId: input.runId,
        agentId: input.agentId,
        callId: input.callId,
        tool: input.tool,
        input: input.input,
        summary: input.summary || input.tool,
        createdAt: Date.now(),
      };
      return new Promise<"allow" | "deny">((resolve) => {
        const onAbort = () => finish(req.id, "deny");
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.set(req.id, {
          req,
          resolve,
          cleanup: () => signal?.removeEventListener("abort", onAbort),
        });
        try {
          ctx.bus.emit("approval.requested", req);
        } catch (e) {
          ctx.log.warn("emit approval.requested failed", e);
        }
        changed(req.threadId, req.runId);
      });
    },
    resolve: (id, decision) => finish(id, decision),
    list(threadId) {
      const all = [...pending.values()].map((p) => p.req);
      return (threadId ? all.filter((r) => r.threadId === threadId) : all).sort((a, b) => a.createdAt - b.createdAt);
    },
    pendingCount({ runId, threadId }) {
      let n = 0;
      for (const p of pending.values()) {
        if (runId && p.req.runId !== runId) continue;
        if (threadId && p.req.threadId !== threadId) continue;
        n++;
      }
      return n;
    },
    denyRun(runId) {
      for (const [id, p] of [...pending]) if (p.req.runId === runId) finish(id, "deny");
    },
    denyThread(threadId) {
      for (const [id, p] of [...pending]) if (p.req.threadId === threadId) finish(id, "deny");
    },
  };
}
