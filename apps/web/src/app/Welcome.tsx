import { ArrowUp, FolderPlus } from "lucide-react";
import { useRef, useState } from "react";
import { Button, Spinner, Tabs } from "@/components/ui";
import type { ChatMode, ID, ThreadMode } from "@hipide/shared";
import { ModeMenu, ModelMenu, currentMode, nextMode, useNewChatDefaults } from "@/features/chat/options";
import { useApp } from "@/stores/app";
import { useAccounts, useAgents, useDataLoaded, useProject } from "@/stores/data";
import { createThread, defaultSoloAgent } from "@/lib/actions";
import { Logo } from "./Logo";
import { useShell } from "./shellStore";

const STARTERS: Array<{ text: string; mode: ThreadMode }> = [
  { text: "Giải thích kiến trúc project này và cách chạy nó", mode: "solo" },
  { text: "Tìm bug và sửa những lỗi quan trọng nhất", mode: "solo" },
  { text: "Viết test cho phần quan trọng chưa có test rồi chạy thử", mode: "team" },
];

/** New chat screen: type straight away, pick solo or team next to the send button. */
export function Welcome() {
  const loaded = useDataLoaded();
  const projectId = useApp((s) => s.projectId);
  const project = useProject(projectId);
  const accounts = useAccounts();
  const members = useAgents().filter((a) => a.enabled);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<ThreadMode>("solo");
  const defaults = useNewChatDefaults();
  const [plan, setPlan] = useState(false);
  const [pick, setPick] = useState<{ agentId: ID; model: string | null } | null>(null);
  const agent = members.find((a) => a.id === pick?.agentId) ?? defaultSoloAgent();
  const chatMode: ChatMode | null = plan ? "plan" : defaults.chatMode;
  const shownMode = currentMode(chatMode, agent);
  const setChatMode = (m: ChatMode) => {
    setPlan(m === "plan");
    defaults.remember({ chatMode: m });
  };
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  if (!loaded) {
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  }

  const send = async () => {
    const firstMessage = text.trim();
    if (!firstMessage || sending) return;
    setSending(true);
    await createThread({ mode, firstMessage, chatMode, ...(mode === "solo" && agent ? { participantAgentIds: [agent.id], model: pick?.model ?? null } : {}) });
    setSending(false);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[680px] px-6 pb-12 pt-[14vh]">
        <Logo size={40} />
        {!project ? (
          <>
            <h1 className="mt-6 text-[20px] font-semibold">Mở một thư mục để bắt đầu</h1>
            <p className="mb-5 mt-1.5 text-[13.5px] text-muted">Agent sẽ đọc, sửa và chạy code trong thư mục bạn chọn.</p>
            <Button variant="primary" onClick={() => useShell.getState().setOpenFolder(true)}>
              <FolderPlus size={15} />
              Mở thư mục
            </Button>
          </>
        ) : (
          <>
            <h1 className="mb-4 mt-6 text-[20px] font-semibold">Cần làm gì trong {project.name}?</h1>
            <div className="rounded-xl border border-line bg-elev focus-within:border-clay">
              <textarea
                ref={inputRef}
                autoFocus
                rows={3}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Tab" && e.shiftKey) {
                    e.preventDefault();
                    setChatMode(nextMode(shownMode));
                  }
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
                aria-label="Tin nhắn đầu tiên"
                placeholder={mode === "team" ? "Nhắn cho cả nhóm…" : "Nhắn cho agent…"}
                className="block w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[13px] leading-relaxed text-fg outline-none placeholder:text-faint"
              />
              <div className="flex min-w-0 flex-wrap items-center gap-1 px-1.5 pb-1.5">
                <Tabs<ThreadMode> value={mode} onChange={setMode} className="bg-transparent p-0" items={[{ value: "solo", label: "Solo" }, { value: "team", label: "Team" }]} />
                {mode === "solo" ? (
                  <ModelMenu members={members} agent={agent} model={pick?.model} effort={defaults.effort} team={false} up={false} onPick={(agentId, model) => setPick({ agentId, model })} />
                ) : (
                  <button type="button" className="min-w-0 truncate rounded-md px-1.5 text-[12px] leading-[26px] text-muted hover:bg-hover hover:text-fg" title="Chọn ai trong nhóm" onClick={() => useShell.getState().openNewThread("team")}>
                    {members.length ? members.map((a) => a.name).join(", ") : "Chọn thành viên"}
                  </button>
                )}
                <span className="flex-1" />
                <ModeMenu mode={shownMode} effort={defaults.effort} up={false} onMode={setChatMode} onEffort={(effort) => defaults.remember({ effort })} />
                <Button size="icon" variant="primary" aria-label="Gửi" title="Gửi (Enter)" disabled={!text.trim()} loading={sending} onClick={() => void send()} className="h-[26px] w-[26px]">
                  {!sending && <ArrowUp size={16} />}
                </Button>
              </div>
            </div>
            {accounts.length === 0 && (
              <p className="mt-3 text-[13px] text-warn">
                Chưa có tài khoản AI nào.{" "}
                <button className="font-medium underline underline-offset-2" onClick={() => useApp.getState().openSettings("accounts")}>
                  Thêm tài khoản
                </button>
              </p>
            )}
            <ul className="mt-6 -ml-2">
              {STARTERS.map((s) => (
                <li key={s.text}>
                  <button
                    className="w-full rounded-md px-2 py-1.5 text-left text-[13.5px] text-muted transition-colors hover:bg-hover hover:text-fg"
                    onClick={() => {
                      setText(s.text);
                      setMode(s.mode);
                      inputRef.current?.focus();
                    }}
                  >
                    {s.text}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
