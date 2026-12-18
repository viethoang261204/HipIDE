import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, Crown, MessageSquare, Plus, Users } from "lucide-react";
import type { ID, ThreadMode } from "@hipide/shared";
import { AgentAvatar, Button, Input, Label, Modal, cn } from "@/components/ui";
import { useAgents } from "@/stores/data";
import { useApp } from "@/stores/app";
import { createThread, defaultLeadAgent, defaultSoloAgent } from "@/lib/actions";
import { useShell } from "./shellStore";

export function NewThreadDialog() {
  const { open, mode: initialMode } = useShell((s) => s.newThread);
  const close = useShell((s) => s.closeNewThread);
  const agents = useAgents();
  const enabled = useMemo(() => agents.filter((a) => a.enabled), [agents]);

  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<ThreadMode>("solo");
  const [selected, setSelected] = useState<ID[]>([]);
  const [lead, setLead] = useState<ID | null>(null);
  const [busy, setBusy] = useState(false);

  // reset each time the dialog opens
  useEffect(() => {
    if (!open) return;
    setTitle("");
    setMode(initialMode);
    if (initialMode === "solo") {
      const a = defaultSoloAgent();
      setSelected(a ? [a.id] : []);
      setLead(a?.id ?? null);
    } else {
      setSelected(enabled.map((a) => a.id));
      setLead(defaultLeadAgent(enabled)?.id ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialMode]);

  const switchMode = (m: ThreadMode) => {
    setMode(m);
    if (m === "solo") {
      const keep = selected.find((id) => id !== lead) ?? selected[0] ?? defaultSoloAgent()?.id;
      setSelected(keep ? [keep] : []);
      setLead(keep ?? null);
    } else {
      const all = selected.length > 1 ? selected : enabled.map((a) => a.id);
      setSelected(all);
      const cands = enabled.filter((a) => all.includes(a.id));
      setLead(defaultLeadAgent(cands)?.id ?? all[0] ?? null);
    }
  };

  const toggle = (id: ID) => {
    if (mode === "solo") {
      setSelected([id]);
      setLead(id);
      return;
    }
    setSelected((cur) => {
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      if (lead && !next.includes(lead)) setLead(next[0] ?? null);
      if (!lead && next[0]) setLead(next[0]);
      return next;
    });
  };

  const canCreate = selected.length > 0 && (mode === "solo" || !!lead) && !busy;

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    const t = await createThread({
      title,
      mode,
      participantAgentIds: selected,
      leadAgentId: mode === "team" ? lead : selected[0] ?? null,
    });
    setBusy(false);
    if (t) close();
  };

  return (
    <Modal
      open={open}
      onClose={close}
      width={600}
      title={
        <div className="flex items-center gap-2">
          <Plus size={15} className="text-accent" /> New chat
        </div>
      }
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!canCreate} loading={busy} onClick={submit}>
            Create {mode === "team" ? "team chat" : "chat"}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div>
          <Label hint="Optional – the lead agent can rename it later">Title</Label>
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Refactor auth flow" />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <ModeCard
            active={mode === "solo"}
            onClick={() => switchMode("solo")}
            icon={<MessageSquare size={16} />}
            title="Solo"
            desc="One agent, direct conversation. Fast and focused."
          />
          <ModeCard
            active={mode === "team"}
            onClick={() => switchMode("team")}
            icon={<Users size={16} />}
            title="Team"
            desc="A lead plans and delegates tasks to teammates working in parallel."
          />
        </div>

        <div>
          <Label hint={mode === "solo" ? "Pick the agent you want to talk to" : "Pick teammates, then choose who leads (crown)"}>
            {mode === "solo" ? "Agent" : `Team · ${selected.length} selected`}
          </Label>
          {enabled.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line p-4 text-center text-xs text-muted">
              No enabled agents yet.{" "}
              <button
                type="button"
                className="text-accent hover:underline"
                onClick={() => {
                  close();
                  useApp.getState().openSettings("agents");
                }}
              >
                Create an agent
              </button>
            </div>
          ) : (
            <div className="grid max-h-[300px] grid-cols-2 gap-1.5 overflow-auto pr-1">
              {enabled.map((a) => {
                const on = selected.includes(a.id);
                const isLead = mode === "team" && lead === a.id;
                return (
                  <div
                    key={a.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => toggle(a.id)}
                    onKeyDown={(e) => (e.key === " " || e.key === "Enter") && (e.preventDefault(), toggle(a.id))}
                    className={cn(
                      "group flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 transition-colors",
                      on ? "border-accent/60 bg-accent/10" : "border-line bg-elev hover:bg-hover",
                    )}
                  >
                    <AgentAvatar avatar={a.avatar} color={a.color} size={26} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 truncate text-[13px] font-medium">
                        {a.name}
                        {isLead && <Crown size={12} className="text-warn" />}
                      </div>
                      <div className="truncate text-[11px] capitalize text-muted">{a.role}</div>
                    </div>
                    {mode === "team" && on && (
                      <button
                        type="button"
                        title="Make lead"
                        onClick={(e) => {
                          e.stopPropagation();
                          setLead(a.id);
                        }}
                        className={cn(
                          "rounded p-1 transition-colors",
                          isLead ? "text-warn" : "text-faint opacity-0 hover:text-warn group-hover:opacity-100",
                        )}
                      >
                        <Crown size={13} />
                      </button>
                    )}
                    <span
                      className={cn(
                        "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                        on ? "border-accent bg-accent text-white" : "border-line",
                      )}
                    >
                      {on && <Check size={10} strokeWidth={3} />}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

function ModeCard({ active, onClick, icon, title, desc }: { active: boolean; onClick: () => void; icon: ReactNode; title: string; desc: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex flex-col gap-1 rounded-xl border p-3 text-left transition-all",
        active ? "border-accent/70 bg-accent/10 shadow-[0_0_0_1px_var(--color-accent)]" : "border-line bg-elev hover:bg-hover",
      )}
    >
      <div className={cn("flex items-center gap-2 text-[13px] font-semibold", active ? "text-fg" : "text-muted")}>
        <span className={cn("flex h-6 w-6 items-center justify-center rounded-md", active ? "gradient-accent text-white" : "bg-hover")}>{icon}</span>
        {title}
      </div>
      <div className="text-[11px] leading-snug text-muted">{desc}</div>
    </button>
  );
}
