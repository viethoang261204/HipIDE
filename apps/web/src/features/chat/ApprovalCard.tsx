import { memo, useEffect, useState } from "react";
import type { ApprovalDecision, ApprovalRequest } from "@hipide/shared";
import { ShieldAlert } from "lucide-react";
import { rpc } from "@/lib/rpc";
import { AgentAvatar, Button, cn, toast } from "@/components/ui";
import { useAgent } from "@/stores/data";
import { prettyToolName, toPrettyJson, toolSummary } from "./utils";

const inFlight = new Set<string>();

export async function decide(approval: ApprovalRequest, decision: ApprovalDecision) {
  if (inFlight.has(approval.id)) return;
  inFlight.add(approval.id);
  try {
    await rpc("chat.approve", { approvalId: approval.id, decision });
  } catch (e) {
    toast.error("Không gửi được quyết định", { description: (e as Error).message });
  } finally {
    inFlight.delete(approval.id);
  }
}

export function ApprovalButtons({ approval, compact }: { approval: ApprovalRequest; compact?: boolean }) {
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const go = async (d: ApprovalDecision) => {
    setBusy(d);
    await decide(approval, d);
    setBusy(null);
  };
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button size="sm" variant="primary" loading={busy === "allow"} onClick={() => go("allow")} title="Allow (Alt+A)" className={cn(compact && "h-6 px-2")}>
        Allow
      </Button>
      <Button size="sm" variant="secondary" loading={busy === "allow-always"} onClick={() => go("allow-always")} title="Always allow this tool (Alt+Shift+A)" className={cn(compact && "h-6 px-2")}>
        Always
      </Button>
      <Button size="sm" variant="danger" loading={busy === "deny"} onClick={() => go("deny")} title="Deny (Alt+D)" className={cn(compact && "h-6 px-2")}>
        Deny
      </Button>
    </div>
  );
}

export const ApprovalCard = memo(function ApprovalCard({ approval, first }: { approval: ApprovalRequest; first: boolean }) {
  const agent = useAgent(approval.agentId);
  const [showInput, setShowInput] = useState(false);
  const input = toPrettyJson(approval.input);
  const summary = approval.summary || toolSummary(approval.tool, approval.input);
  return (
    <div className="chat-fade-in rounded-xl border border-warn/40 bg-warn/[0.06] p-3 shadow-[0_0_0_1px_rgba(245,158,11,0.05)]">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
            {agent && <AgentAvatar avatar={agent.avatar} color={agent.color} size={16} />}
            <span className="font-medium text-fg">{agent?.name ?? "Agent"}</span>
            <span className="text-muted">muốn chạy</span>
            <code className="rounded bg-elev px-1.5 py-0.5 font-mono text-[11.5px] text-warn">{prettyToolName(approval.tool)}</code>
          </div>
          {summary && <div className="mt-1 break-all font-mono text-[12px] text-fg/90">{summary}</div>}
          {input && (
            <button type="button" className="mt-1 text-[11px] text-muted hover:text-fg" onClick={() => setShowInput((v) => !v)}>
              {showInput ? "Ẩn input" : "Xem input"}
            </button>
          )}
          {showInput && <pre className="chat-scroll mt-1 max-h-56 overflow-auto rounded-md bg-bg/60 p-2 font-mono text-[11.5px] text-muted whitespace-pre-wrap break-all">{input}</pre>}
        </div>
      </div>
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <span className="text-[10.5px] text-faint">{first ? "Alt+A allow · Alt+Shift+A always · Alt+D deny" : ""}</span>
        <ApprovalButtons approval={approval} />
      </div>
    </div>
  );
});

/** keyboard shortcuts act on the oldest pending approval */
export function useApprovalShortcuts(approvals: ApprovalRequest[]) {
  const first = approvals[0];
  useEffect(() => {
    if (!first) return;
    const h = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === "a" || e.code === "KeyA") {
        e.preventDefault();
        void decide(first, e.shiftKey ? "allow-always" : "allow");
      } else if (k === "d" || e.code === "KeyD") {
        e.preventDefault();
        void decide(first, "deny");
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [first]);
}
