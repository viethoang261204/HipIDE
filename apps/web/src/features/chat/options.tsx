/** Mode, effort and model pickers of the composer, shared by the new-chat screen and open chats. */
import { useState, type ReactNode } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { Check, ChevronDown, CodeXml, Hand, ScrollText, ShieldOff, Zap } from "lucide-react";
import type { AgentProfile, ChatMode, Effort, ID, PermissionMode } from "@hipide/shared";
import { ModelIcon } from "@/components/AiIcon";
import { cn } from "@/components/ui";
import { Popover } from "@/app/bits";
import { useAccounts } from "@/stores/data";
import { agentModel, shortModel } from "./utils";

interface ModeInfo {
  id: ChatMode;
  label: string;
  desc: string;
  icon: typeof Hand;
}

export const MODES: ModeInfo[] = [
  { id: "manual", label: "Manual", desc: "Hỏi trước khi sửa file và chạy hầu hết các lệnh", icon: Hand },
  { id: "accept-edits", label: "Accept edits", desc: "Tự sửa file trong project, còn lại vẫn hỏi", icon: CodeXml },
  { id: "plan", label: "Plan", desc: "Đọc code rồi đưa kế hoạch, chưa sửa gì", icon: ScrollText },
  { id: "auto", label: "Auto", desc: "Tự chạy việc ít rủi ro, chỉ hỏi khi việc đó đáng ngại", icon: Zap },
];

export const EFFORT_LEVELS: Array<{ id: Effort; label: string }> = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];
export const effortLabel = (e: Effort | null | undefined) => EFFORT_LEVELS.find((x) => x.id === e)?.label ?? "mặc định";

const FROM_PERMISSION: Record<PermissionMode, ChatMode | null> = { ask: "manual", "auto-edit": "accept-edits", "read-only": "plan", "full-auto": null };

/** what applies right now; null = the agent is set to run everything without asking */
export function currentMode(chatMode: ChatMode | null | undefined, agent: AgentProfile | undefined): ChatMode | null {
  return chatMode ?? (agent ? FROM_PERMISSION[agent.permissionMode] : "accept-edits");
}

export function nextMode(m: ChatMode | null): ChatMode {
  const i = MODES.findIndex((x) => x.id === m);
  return MODES[(i + 1) % MODES.length]!.id;
}

/** new chats start with what was used last; plan mode is for one job, so it does not carry over */
interface NewChatDefaults {
  chatMode: ChatMode | null;
  effort: Effort | null;
  remember(p: { chatMode?: ChatMode | null; effort?: Effort | null }): void;
}
export const useNewChatDefaults = create<NewChatDefaults>()(
  persist(
    (set) => ({
      chatMode: null,
      effort: null,
      remember: (p) => set((s) => ({ chatMode: p.chatMode === undefined || p.chatMode === "plan" ? s.chatMode : p.chatMode, effort: p.effort === undefined ? s.effort : p.effort })),
    }),
    { name: "hipide-new-chat" },
  ),
);

const place = (up: boolean) => (up ? "bottom-full top-auto mb-1.5 mt-0" : "");
const chip = "flex h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 text-[12px] text-muted hover:bg-hover hover:text-fg";

export function ModeMenu({
  mode,
  effort,
  up = true,
  open,
  onOpenChange,
  onMode,
  onEffort,
}: {
  mode: ChatMode | null;
  effort: Effort | null | undefined;
  up?: boolean;
  open?: boolean;
  onOpenChange?: (o: boolean) => void;
  onMode: (m: ChatMode) => void;
  onEffort: (e: Effort | null) => void;
}) {
  const cur = MODES.find((m) => m.id === mode);
  const Icon = cur?.icon ?? ShieldOff;
  return (
    <Popover
      align="end"
      open={open}
      onOpenChange={onOpenChange}
      className={cn("w-[340px] max-w-[80vw] p-0", place(up))}
      trigger={({ open: o, toggle }) => (
        <button type="button" onClick={toggle} aria-haspopup="menu" aria-expanded={o} title="Chế độ làm việc (Shift+Tab để đổi)" className={cn(chip, o && "bg-hover text-fg", mode === "plan" && "text-accent-2", mode === "auto" && "text-clay")}>
          <Icon size={14} className="shrink-0" />
          <span className="truncate">{cur?.label ?? "Toàn quyền"}</span>
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="flex items-center justify-between px-3 pb-1 pt-2.5 text-[12px] text-faint">
            <span>Mode</span>
            <span>Shift + Tab để đổi</span>
          </div>
          <div role="menu" className="p-1">
            {MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="menuitemradio"
                aria-checked={m.id === mode}
                onClick={() => {
                  onMode(m.id);
                  close();
                }}
                className={cn("flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-hover", m.id === mode && "bg-hover")}
              >
                <m.icon size={15} className="mt-0.5 shrink-0 text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] text-fg">{m.label}</span>
                  <span className="block text-[12px] leading-snug text-muted">{m.desc}</span>
                </span>
                {m.id === mode && <Check size={14} className="mt-0.5 shrink-0" />}
              </button>
            ))}
            {!cur && <div className="px-2 py-1.5 text-[12px] text-muted">Agent này đang được đặt toàn quyền trong Settings. Chọn một mode để đổi riêng cho chat này.</div>}
          </div>
          <EffortRow effort={effort} onChange={onEffort} />
        </>
      )}
    </Popover>
  );
}

function EffortRow({ effort, onChange }: { effort: Effort | null | undefined; onChange: (e: Effort | null) => void }) {
  const at = EFFORT_LEVELS.findIndex((e) => e.id === effort);
  return (
    <div className="flex items-center gap-3 border-t border-line px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-[13px]">
        Effort <span className="text-muted">({effortLabel(effort)})</span>
      </span>
      {effort && (
        <button type="button" onClick={() => onChange(null)} className="text-[11.5px] text-faint hover:text-fg">
          Mặc định
        </button>
      )}
      <div
        role="slider"
        tabIndex={0}
        aria-label="Effort"
        aria-valuemin={1}
        aria-valuemax={5}
        aria-valuenow={at + 1}
        aria-valuetext={effortLabel(effort)}
        onKeyDown={(e) => {
          const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (!d) return;
          e.preventDefault();
          onChange(EFFORT_LEVELS[Math.min(4, Math.max(0, at + d))]!.id);
        }}
        className="flex h-[18px] items-center rounded-full bg-hover px-0.5"
      >
        {EFFORT_LEVELS.map((e, i) => (
          <button key={e.id} type="button" tabIndex={-1} title={e.label} onClick={() => onChange(e.id)} className="flex h-[18px] w-[18px] items-center justify-center">
            <span className={cn("rounded-full", i === at ? "h-3.5 w-3.5 bg-fg" : i < at ? "h-1.5 w-1.5 bg-fg/70" : "h-1 w-1 bg-faint")} />
          </button>
        ))}
      </div>
    </div>
  );
}

/** solo: pick any member and one of its models. Team: each member's own model. */
export function ModelMenu({
  members,
  agent,
  model,
  effort,
  team,
  up = true,
  open,
  onOpenChange,
  onPick,
}: {
  members: AgentProfile[];
  /** solo: who answers */
  agent: AgentProfile | undefined;
  /** solo: this chat's model, null = the agent's own */
  model: string | null | undefined;
  effort: Effort | null | undefined;
  team: boolean;
  up?: boolean;
  open?: boolean;
  onOpenChange?: (o: boolean) => void;
  onPick: (agentId: ID, model: string | null) => void;
}) {
  const accounts = useAccounts();
  const [query, setQuery] = useState("");
  const shown = model || agentModel(agent, accounts);
  const suffix = effort ? ` · ${effortLabel(effort)}` : "";

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setQuery("");
        onOpenChange?.(o);
      }}
      className={cn("w-[320px] max-w-[80vw] p-0", place(up))}
      trigger={({ open: o, toggle }) => (
        <button type="button" onClick={toggle} aria-haspopup="menu" aria-expanded={o} title="Chọn model" className={cn(chip, "max-w-[230px]", o && "bg-hover text-fg")}>
          {team ? (
            <span className="truncate">{members.length} model{suffix}</span>
          ) : (
            <>
              {shown && <ModelIcon model={shown} size={13} />}
              <span className="truncate">
                {shown ? shortModel(shown) : (agent?.name ?? "Chọn model")}
                {suffix}
              </span>
            </>
          )}
          <ChevronDown size={12} className="shrink-0 text-faint" />
        </button>
      )}
    >
      {(close) => (
        <>
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm model…"
            aria-label="Tìm model"
            className="w-full border-b border-line bg-transparent px-3 py-2 text-[13px] text-fg outline-none placeholder:text-faint"
          />
          <div className="chat-scroll max-h-[320px] overflow-y-auto p-1">
            {members.map((a) => {
              const acc = accounts.find((x) => x.id === a.accountId);
              const q = query.trim().toLowerCase();
              const models = (acc?.models ?? []).filter((m) => !q || `${m.id} ${m.label} ${a.name}`.toLowerCase().includes(q));
              if (q && !models.length) return null;
              const current = team ? agentModel(a, accounts) : a.id === agent?.id ? shown : null;
              return (
                <div key={a.id} className="pb-1">
                  <div className="truncate px-2 pb-0.5 pt-1.5 text-[11.5px] text-faint">
                    {a.name}
                    {acc && acc.label !== a.name ? ` · ${acc.label}` : ""}
                  </div>
                  {models.length === 0 && <Choice active={a.id === agent?.id} onClick={() => (onPick(a.id, null), close())} label={agentModel(a, accounts) ?? "Model mặc định"} />}
                  {models.map((m) => (
                    <Choice
                      key={m.id}
                      active={m.id === current}
                      icon={<ModelIcon model={m.id} size={14} />}
                      label={m.label || m.id}
                      onClick={() => {
                        onPick(a.id, m.id);
                        if (!team) close();
                      }}
                    />
                  ))}
                </div>
              );
            })}
            {members.length === 0 && <div className="px-2 py-3 text-[12.5px] text-muted">Chưa có agent nào. Thêm tài khoản AI trong Settings.</div>}
          </div>
        </>
      )}
    </Popover>
  );
}

function Choice({ active, icon, label, onClick }: { active: boolean; icon?: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={active} onClick={onClick} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] hover:bg-hover", active && "bg-hover")}>
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {active && <Check size={13} className="shrink-0" />}
    </button>
  );
}
