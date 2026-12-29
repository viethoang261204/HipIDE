/** Decisions the user has to make, docked above the composer: tool approvals and the plan. Numbered, so 1 / 2 / 3 answers. */
import { useEffect, useState, type ReactNode } from "react";
import type { ApprovalDecision, ApprovalRequest, ChatMode, ID } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { updateThread } from "@/lib/actions";
import { cn, toast } from "@/components/ui";
import { useAgent } from "@/stores/data";
import { prettyToolName, toPrettyJson, toolFamily, toolSummary } from "./utils";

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

interface Option {
  label: ReactNode;
  run: () => void;
}

/** digits work unless the user is typing something */
function typing(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.closest(".xterm, .monaco-editor")) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) return t.dataset.composer === undefined || t.value !== "";
  return t instanceof HTMLSelectElement || t.isContentEditable;
}

function Dock({ title, children, options, hint }: { title: ReactNode; children?: ReactNode; options: Option[]; hint?: ReactNode }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || typing(e.target)) return;
      const o = options[Number(e.key) - 1];
      if (!o) return;
      e.preventDefault();
      o.run();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [options]);
  return (
    <div role="group" className="chat-fade-in mb-2 rounded-xl border border-clay/70 bg-panel p-3">
      <div className="text-[13px] font-semibold">{title}</div>
      {children}
      <div className="mt-2.5 space-y-1">
        {options.map((o, i) => (
          <button
            key={i}
            type="button"
            onClick={o.run}
            className={cn("flex w-full items-center gap-2 rounded-md border px-2.5 py-1 text-left text-[13px]", i === 0 ? "border-accent bg-accent text-on-accent hover:bg-accent/90" : "border-line bg-elev hover:bg-hover")}
          >
            <span className={cn("w-3 shrink-0 tabular-nums", i === 0 ? "text-on-accent" : "text-faint")}>{i + 1}</span>
            <span className="min-w-0 truncate">{o.label}</span>
          </button>
        ))}
      </div>
      {hint && <div className="mt-2 text-[12px] text-muted">{hint}</div>}
    </div>
  );
}

export function ApprovalDock({ approvals }: { approvals: ApprovalRequest[] }) {
  const a = approvals[0]!;
  const agent = useAgent(a.agentId);
  const [full, setFull] = useState(false);
  const name = prettyToolName(a.tool);
  const fam = toolFamily(a.tool);
  const what = fam === "bash" ? "chạy lệnh này" : fam === "edit" ? "sửa file này" : `dùng ${name}`;
  const summary = toolSummary(a.tool, a.input) || a.summary;
  const input = toPrettyJson(a.input);
  return (
    <Dock
      title={
        <>
          Cho {agent?.name ?? "agent"} {what}?
          {approvals.length > 1 && <span className="ml-2 font-normal text-muted">còn {approvals.length - 1} yêu cầu nữa</span>}
        </>
      }
      options={[
        { label: "Cho phép", run: () => void decide(a, "allow") },
        { label: `Cho phép, và từ giờ ${agent?.name ?? "agent này"} dùng ${name} không cần hỏi`, run: () => void decide(a, "allow-always") },
        { label: "Không cho", run: () => void decide(a, "deny") },
      ]}
    >
      <pre className="chat-scroll mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-bg px-2.5 py-1.5 font-mono text-[12px] leading-[18px]">{full ? input : summary}</pre>
      {input && input !== summary && (
        <button type="button" onClick={() => setFull((v) => !v)} className="mt-1 text-[12px] text-muted hover:text-fg">
          {full ? "Xem gọn" : "Xem đầy đủ"}
        </button>
      )}
    </Dock>
  );
}

/** agents in plan mode write their plan under this heading (see planModePrompt on the server) */
export const PLAN_HEADING = /^#{1,4}\s*(kế hoạch|plan)\b/im;

export function PlanDock({ threadId, onGo }: { threadId: ID; onGo?: () => void }) {
  const [busy, setBusy] = useState(false);
  const go = async (chatMode: ChatMode) => {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await updateThread(threadId, { chatMode }))) return;
      await rpc("chat.send", { threadId, text: "Duyệt kế hoạch. Làm theo đó nhé." });
      onGo?.();
    } catch (e) {
      toast.error("Không gửi được", { description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dock
      title="Duyệt kế hoạch này?"
      hint="Muốn đổi gì thì nhắn bên dưới, chat vẫn ở chế độ Plan."
      options={[
        { label: "Làm luôn, chỉ hỏi khi việc đó đáng ngại (Auto)", run: () => void go("auto") },
        { label: "Làm, tự sửa file, hỏi trước khi chạy lệnh (Accept edits)", run: () => void go("accept-edits") },
        { label: "Làm, hỏi trước từng bước (Manual)", run: () => void go("manual") },
      ]}
    />
  );
}

/** Alt shortcuts act on the oldest pending approval, also while typing */
export function useApprovalShortcuts(approvals: ApprovalRequest[]) {
  const first = approvals[0];
  useEffect(() => {
    if (!first) return;
    const h = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.code === "KeyA") {
        e.preventDefault();
        void decide(first, e.shiftKey ? "allow-always" : "allow");
      } else if (e.code === "KeyD") {
        e.preventDefault();
        void decide(first, "deny");
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [first]);
}
