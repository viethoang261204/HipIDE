import { useEffect, useRef, useState } from "react";
import { Plus, User, Users } from "lucide-react";
import type { Thread } from "@hipide/shared";
import { startNewChat, updateThread } from "@/lib/actions";
import { useApp } from "@/stores/app";
import { useAgents } from "@/stores/data";
import { useChatStore } from "@/features/chat/store";
import { fmtUsage } from "@/features/chat/utils";
import { AvatarStack, IconButton, MOD, StatusDot } from "./bits";

export function ThreadHeader({ thread }: { thread: Thread }) {
  const participants = useAgents().filter((a) => thread.participantAgentIds.includes(a.id));
  const usage = useChatStore((s) => {
    const td = s.threads[thread.id];
    if (!td) return "";
    let i = 0;
    let o = 0;
    let c: number | undefined;
    for (const id of td.ids) {
      const u = td.byId[id]!.usage;
      if (!u) continue;
      i += u.inputTokens || 0;
      o += u.outputTokens || 0;
      if (u.costUsd != null) c = (c ?? 0) + u.costUsd;
    }
    return i || o ? (fmtUsage({ inputTokens: i, outputTokens: o, costUsd: c }) ?? "") : "";
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(thread.title);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    setDraft(thread.title);
    requestAnimationFrame(() => inputRef.current?.select());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const commit = () => {
    setEditing(false);
    const v = draft.trim();
    if (v && v !== thread.title) void updateThread(thread.id, { title: v });
  };
  const team = thread.mode === "team";

  return (
    <div className="flex h-[35px] shrink-0 items-center gap-2 border-b border-line bg-bg px-3">
      {thread.status !== "idle" && <StatusDot status={thread.status} />}
      {editing ? (
        <input
          ref={inputRef}
          value={draft}
          aria-label="Tên chat"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setEditing(false);
          }}
          className="h-6 w-[min(360px,40vw)] rounded-md border border-accent-2 bg-elev px-1.5 text-[13px] text-fg outline-none"
        />
      ) : (
        <button onClick={() => setEditing(true)} title="Đổi tên" className="min-w-0 truncate rounded-md px-1 py-0.5 text-left text-[13px] hover:bg-hover">
          {thread.title || "Untitled chat"}
        </button>
      )}
      <span className="min-w-0 flex-1" />
      {usage && (
        <button
          onClick={() => useApp.getState().openSettings("usage")}
          title="Token của chat này. Bấm để mở bảng usage"
          className="hidden shrink-0 text-[11.5px] tabular-nums text-faint hover:text-fg lg:block"
        >
          {usage}
        </button>
      )}
      <button
        type="button"
        className="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-[12px] text-muted hover:bg-hover hover:text-fg"
        onClick={() => void updateThread(thread.id, { mode: team ? "solo" : "team" })}
        title={team ? "Chat nhóm: cả nhóm cùng trả lời. Bấm để chuyển sang một agent" : "Một agent trả lời. Bấm để chuyển sang chat nhóm"}
      >
        {team ? <Users size={13} /> : <User size={13} />}
        {team ? "Team" : "Solo"}
      </button>
      {participants.length > 0 && (
        <button type="button" onClick={() => useApp.getState().openSide("agents")} className="shrink-0" title={participants.map((a) => a.name).join(", ")}>
          <AvatarStack agents={participants} size={20} max={5} />
        </button>
      )}
      <IconButton title={`Chat mới (${MOD}+N)`} onClick={startNewChat} className="h-6 w-6">
        <Plus size={15} />
      </IconButton>
    </div>
  );
}
