/**
 * Chat view for one thread: header, live message list (stick-to-bottom, lazy history),
 * inline approvals, live team-activity strip and the composer.
 */
import "./chat.css";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentProfile, AgentRun, ID, Thread } from "@hipide/shared";
import { AlertTriangle, ArrowDown, Eye, RotateCcw, X } from "lucide-react";
import { rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { useAgents, useApprovals, useRuns, useThread } from "@/stores/data";
import { AgentAvatar, Button, Empty, Spinner, cn, toast } from "@/components/ui";
import { useChatPrefs, useChatStore } from "./store";
import { MessageRow } from "./MessageRow";
import { ApprovalDock, PLAN_HEADING, PlanDock, useApprovalShortcuts } from "./ApprovalCard";
import { Composer, type ComposerHandle } from "./Composer";
import { ChatCtx, fmtElapsed, fmtTokens } from "./utils";

const ACTIVE = new Set(["queued", "running", "waiting-approval"]);
const EMPTY_IDS: ID[] = [];

export function ChatView({ threadId }: { threadId: ID }) {
  const load = useChatStore((s) => s.load);
  const loadMore = useChatStore((s) => s.loadMore);
  const status = useChatStore((s) => s.threads[threadId]?.status);
  const error = useChatStore((s) => s.threads[threadId]?.error);
  const ids = useChatStore((s) => s.threads[threadId]?.ids ?? EMPTY_IDS);
  const hasMore = useChatStore((s) => !!s.threads[threadId]?.hasMore);
  const loadingMore = useChatStore((s) => !!s.threads[threadId]?.loadingMore);
  const storeThread = useChatStore((s) => s.threads[threadId]?.thread);
  const dataThread = useThread(threadId);
  const thread = dataThread ?? storeThread;
  const clearedAt = useChatPrefs((s) => s.clearedAt[threadId]);
  const clearView = useChatPrefs((s) => s.clearView);
  const runs = useRuns(threadId);
  const approvals = useApprovals(threadId);
  const composerRef = useRef<ComposerHandle>(null);

  useEffect(() => {
    void load(threadId);
  }, [threadId, load]);

  useApprovalShortcuts(approvals);

  // messages hidden by /clear (local view marker)
  const hiddenCount = useChatStore((s) => {
    const td = s.threads[threadId];
    if (!td || !clearedAt) return 0;
    let n = 0;
    for (const id of td.ids) if (td.byId[id]!.createdAt <= clearedAt) n++;
    return n;
  });
  const shownIds = useMemo(() => (hiddenCount ? ids.slice(hiddenCount) : ids), [ids, hiddenCount]);

  const activeRuns = useMemo(() => runs.filter((r) => ACTIVE.has(r.status)), [runs]);
  const running = activeRuns.length > 0 || thread?.status === "running" || thread?.status === "waiting-approval";

  // plan mode: somebody wrote a plan since the user's last message
  const hasPlan = useChatStore((s) => {
    const td = s.threads[threadId];
    if (!td) return false;
    for (const id of [...td.ids].reverse()) {
      const m = td.byId[id]!;
      if (m.role === "user") return false;
      if (m.role === "agent" && m.visibility === "public" && m.parts.some((p) => p.type === "text" && PLAN_HEADING.test(p.text))) return true;
    }
    return false;
  });

  const stopAll = useCallback(async () => {
    try {
      await rpc("chat.stop", { threadId });
    } catch (e) {
      toast.error("Không dừng được", { description: (e as Error).message });
    }
  }, [threadId]);

  // ── scrolling ──
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const anchor = useRef<{ height: number; top: number } | null>(null);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = true;
    setAtBottom(true);
    setUnseen(0);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
    setUnseen(0);
  }, [threadId]);

  // keep pinned to bottom while content grows (streaming, images loading…)
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [threadId, status, !!thread]);

  const prevLen = useRef(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const diff = shownIds.length - prevLen.current;
    prevLen.current = shownIds.length;
    if (!el) return;
    if (anchor.current) {
      // older history was prepended: keep the viewport where it was
      el.scrollTop = el.scrollHeight - anchor.current.height + anchor.current.top;
      anchor.current = null;
      return;
    }
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (diff > 0) setUnseen((n) => n + diff);
  }, [shownIds]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const b = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    stick.current = b;
    if (b !== atBottom) setAtBottom(b);
    if (b && unseen) setUnseen(0);
    if (el.scrollTop < 240 && hasMore && !loadingMore && !hiddenCount && status === "ready") {
      anchor.current = { height: el.scrollHeight, top: el.scrollTop };
      void loadMore(threadId).then(() => {
        // nothing was added → drop the anchor so normal behaviour resumes
        requestAnimationFrame(() => (anchor.current = null));
      });
    }
  };

  const onWheel = (e: React.WheelEvent) => {
    if (e.deltaY < 0) stick.current = false;
  };

  // ── drag & drop anywhere on the view ──
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);

  const ctx = useMemo(() => ({ threadId, projectId: thread?.projectId ?? null }), [threadId, thread?.projectId]);

  if (!thread) {
    if (status === "error") {
      return (
        <Empty icon={<AlertTriangle className="h-6 w-6" />} title="Không mở được cuộc trò chuyện">
          <div className="mb-3">{error}</div>
          <Button size="sm" onClick={() => void load(threadId)}>
            <RotateCcw className="h-3.5 w-3.5" /> Thử lại
          </Button>
        </Empty>
      );
    }
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  }

  const empty = status === "ready" && shownIds.length === 0 && !hiddenCount;

  return (
    <ChatCtx.Provider value={ctx}>
      <div
        className="relative flex h-full min-h-0 flex-col bg-bg"
        onDragEnter={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          dragDepth.current++;
          setDropping(true);
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDropping(false);
        }}
        onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
        onDrop={(e) => {
          dragDepth.current = 0;
          setDropping(false);
          if (e.dataTransfer.files.length) {
            e.preventDefault();
            composerRef.current?.addFiles(e.dataTransfer.files);
          }
        }}
      >
        <div className="relative min-h-0 flex-1">
          <div ref={scrollRef} onScroll={onScroll} onWheel={onWheel} className="chat-scroll absolute inset-0 overflow-y-auto overflow-x-hidden">
            <div ref={contentRef} className="mx-auto w-full max-w-[860px] px-5 pb-6 pt-3">
              {status === "loading" && shownIds.length === 0 && (
                <div className="flex justify-center py-16 text-muted">
                  <Spinner />
                </div>
              )}
              {status === "error" && (
                <div className="my-3 flex items-center gap-2 rounded-lg border border-err/30 bg-err/5 px-3 py-2 text-[12px] text-err">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  <span className="flex-1">Không tải được tin nhắn: {error}</span>
                  <Button size="sm" variant="ghost" onClick={() => void load(threadId)}>
                    Thử lại
                  </Button>
                </div>
              )}
              {hiddenCount > 0 && (
                <div className="flex justify-center py-2">
                  <button
                    type="button"
                    onClick={() => clearView(threadId, null)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-elev px-3 py-1 text-[11.5px] text-muted hover:text-fg"
                  >
                    <Eye className="h-3 w-3" /> Đã ẩn {hiddenCount} tin nhắn cũ · hiện lại
                  </button>
                </div>
              )}
              {!hiddenCount && hasMore && (
                <div className="flex justify-center py-2 text-[11.5px] text-faint">
                  {loadingMore ? <Spinner className="h-3.5 w-3.5" /> : (
                    <button type="button" className="hover:text-fg" onClick={() => void loadMore(threadId)}>
                      Tải tin nhắn cũ hơn
                    </button>
                  )}
                </div>
              )}

              {empty && <EmptyThread thread={thread} onPick={(t) => composerRef.current?.setText(t)} />}

              {shownIds.map((id, i) => (
                <MessageRow key={id} threadId={threadId} id={id} prevId={i > 0 ? shownIds[i - 1]! : null} team={thread.mode === "team"} />
              ))}

            </div>
          </div>

          {!atBottom && (
            <button
              type="button"
              onClick={() => scrollToBottom(true)}
              className="chat-fade-in absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-md border border-line bg-elev px-3 py-1.5 text-[12px] text-fg shadow-lg hover:bg-hover"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              {unseen > 0 ? `${unseen} tin nhắn mới` : "Xuống mới nhất"}
            </button>
          )}
        </div>

        <ActivityStrip threadId={threadId} runs={runs} activeRuns={activeRuns} onStopAll={stopAll} />

        {(approvals.length > 0 || (hasPlan && !running && thread.chatMode === "plan")) && (
          <div className="shrink-0 px-5 pt-1">
            <div className="mx-auto w-full max-w-[820px]">
              {approvals.length > 0 ? <ApprovalDock key={approvals[0]!.id} approvals={approvals} /> : <PlanDock threadId={threadId} />}
            </div>
          </div>
        )}

        <Composer key={threadId} ref={composerRef} thread={thread} running={running} onStop={stopAll} onSent={() => requestAnimationFrame(() => scrollToBottom())} />

        {dropping && (
          <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-clay/70 bg-clay/[0.06]">
            <div className="rounded-xl bg-panel/90 px-4 py-2 text-[13px] font-medium text-fg shadow-lg">Thả file để đính kèm</div>
          </div>
        )}
      </div>
    </ChatCtx.Provider>
  );
}

// ───────────── activity strip ─────────────

function useNow(active: boolean, every = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [active, every]);
  return now;
}

const ActivityStrip = memo(function ActivityStrip({
  threadId,
  runs,
  activeRuns,
  onStopAll,
}: {
  threadId: ID;
  runs: AgentRun[];
  activeRuns: AgentRun[];
  onStopAll: () => void;
}) {
  const now = useNow(activeRuns.length > 0);
  const [dismissed, setDismissed] = useState<Record<ID, true>>({});
  const failed = useMemo(
    () => runs.filter((r) => r.status === "error" && r.error && !dismissed[r.id] && Date.now() - (r.endedAt ?? r.startedAt) < 5 * 60_000).slice(0, 2),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runs, dismissed, now],
  );
  if (!activeRuns.length && !failed.length) return null;
  return (
    <div className="shrink-0 px-5 py-1">
      <div className="mx-auto w-full max-w-[820px] space-y-1">
        {failed.map((r) => (
          <FailedRun key={r.id} run={r} onDismiss={() => setDismissed((d) => ({ ...d, [r.id]: true }))} />
        ))}
        {activeRuns.map((r) => (
          <RunLine key={r.id} threadId={threadId} run={r} now={now} alone={activeRuns.length === 1} />
        ))}
        {activeRuns.length > 1 && (
          <button type="button" onClick={onStopAll} className="text-[12px] text-faint hover:text-fg">
            Dừng cả {activeRuns.length} (Esc)
          </button>
        )}
      </div>
    </div>
  );
});

const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

function Star() {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setI(4);
    const t = setInterval(() => setI((n) => (n + 1) % FRAMES.length), 130);
    return () => clearInterval(t);
  }, []);
  return (
    <span aria-hidden className="inline-block w-4 shrink-0 text-center text-[15px] leading-none text-clay">
      {FRAMES[i]}
    </span>
  );
}

const ACTIVITY_VI: Record<string, string> = { "thinking…": "Đang nghĩ…", "continuing…": "Đang làm tiếp…", "starting…": "Đang khởi động…" };

/** what one agent is doing, how long it has been at it */
function RunLine({ threadId, run, now, alone }: { threadId: ID; run: AgentRun; now: number; alone: boolean }) {
  const agent = useAgents().find((a) => a.id === run.agentId);
  const task = useChatStore((s) => (run.taskId ? s.threads[threadId]?.tasks[run.taskId] : undefined));
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try {
      await rpc("chat.stop", { threadId, runId: run.id });
    } catch (e) {
      toast.error("Không dừng được agent", { description: (e as Error).message });
      setStopping(false);
    }
  };
  const waiting = run.status === "waiting-approval";
  const queued = run.status === "queued";
  const label = waiting ? "Chờ bạn duyệt" : queued ? "Đang chờ lượt" : run.activity ? (ACTIVITY_VI[run.activity] ?? run.activity) : (task?.title ?? "Đang làm…");
  const tokens = run.usage?.outputTokens;
  return (
    <div className="flex min-w-0 items-center gap-2 text-[13px]">
      {waiting || queued ? <span className={cn("w-4 shrink-0 text-center", waiting ? "text-warn" : "text-faint")}>•</span> : <Star />}
      {!alone && <span className="shrink-0 font-medium">{agent?.name ?? "Agent"}</span>}
      <span className={cn("min-w-0 truncate", waiting ? "text-warn" : queued ? "text-muted" : "text-clay")} title={label}>
        {label}
      </span>
      <span className="shrink-0 text-[12px] tabular-nums text-faint">
        {fmtElapsed(now - run.startedAt)}
        {tokens ? ` · ${fmtTokens(tokens)} token` : ""}
      </span>
      <button type="button" onClick={stop} disabled={stopping} title={`Dừng ${agent?.name ?? "agent"}`} className="shrink-0 text-[12px] text-faint hover:text-fg disabled:opacity-50">
        {stopping ? "Đang dừng…" : alone ? "Esc để dừng" : "Dừng"}
      </button>
    </div>
  );
}

function FailedRun({ run, onDismiss }: { run: AgentRun; onDismiss: () => void }) {
  const agent = useAgents().find((a) => a.id === run.agentId);
  const openSettings = useApp((s) => s.openSettings);
  const authish = /auth|api key|401|403|login|credential|unauthori[sz]ed|no account/i.test(run.error ?? "");
  return (
    <div className="chat-fade-in flex items-start gap-2 rounded-lg border border-err/30 bg-err/[0.06] px-2.5 py-1.5 text-[12px]">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-err" />
      <div className="min-w-0 flex-1">
        <span className="font-medium text-fg">{agent?.name ?? "Agent"}</span> <span className="text-err">gặp lỗi:</span>{" "}
        <span className="break-words text-muted">{run.error}</span>
      </div>
      {authish && (
        <Button size="sm" variant="ghost" className="h-6 shrink-0" onClick={() => openSettings("accounts")}>
          Tài khoản
        </Button>
      )}
      <button type="button" onClick={onDismiss} className="shrink-0 rounded p-0.5 text-faint hover:text-fg">
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

// ───────────── empty state ─────────────

const SOLO_SUGGESTIONS = [
  { title: "Giải thích codebase", text: "Hãy đọc qua project này và giải thích kiến trúc tổng quan, các module chính và luồng dữ liệu." },
  { title: "Tìm & sửa bug", text: "Tìm các bug tiềm ẩn hoặc chỗ xử lý lỗi còn thiếu trong project, rồi đề xuất và sửa." },
  { title: "Viết test", text: "Viết unit test cho các hàm quan trọng nhất chưa có test, và chạy thử." },
  { title: "Refactor", text: "Đề xuất các chỗ nên refactor để code dễ đọc và dễ bảo trì hơn, kèm diff." },
];

const TEAM_SUGGESTIONS = [
  { title: "Xin chào cả nhóm", text: "Xin chào cả nhóm" },
  { title: "Làm một tính năng", text: "Cả nhóm cùng làm tính năng này, tự chia việc với nhau nhé: " },
  { title: "Rà soát project", text: "Cả nhóm rà soát project này: tìm bug, xem lại code và viết test. Tự chia nhau rồi báo lại kết quả." },
  { title: "Bàn cách làm", text: "Mọi người đọc qua project rồi bàn xem nên cải thiện gì trước." },
];

function EmptyThread({ thread, onPick }: { thread: Thread; onPick: (text: string) => void }) {
  const agents = useAgents();
  const participants = thread.participantAgentIds.map((id) => agents.find((a) => a.id === id)).filter((a): a is AgentProfile => !!a);
  const team = thread.mode === "team";
  const list = team ? TEAM_SUGGESTIONS : SOLO_SUGGESTIONS;
  const main = participants[0];
  return (
    <div className="mx-auto flex max-w-[620px] flex-col items-start px-2 pb-4 pt-[12vh]">
      <div className="mb-4 flex gap-1.5">
        {(team ? participants.slice(0, 5) : main ? [main] : []).map((p) => (
          <span key={p.id} className="">
            <AgentAvatar avatar={p.avatar} color={p.color} size={32} />
          </span>
        ))}
      </div>
      <div className="text-[17px] font-semibold text-fg">
        {team ? (participants.length ? `Nhóm có ${participants.map((p) => p.name).join(", ")}` : "Nhóm chưa có ai") : main ? `Chat với ${main.name}` : "Bắt đầu trò chuyện"}
      </div>
      <div className="mt-1 max-w-md text-[12.5px] text-muted">
        {team
          ? "Nhắn gì thì cả nhóm đều thấy và trả lời. Giao việc thì các bạn ấy tự nhận hoặc tự chia nhau. Gõ @ để hỏi riêng một người."
          : main?.description || "Hỏi bất cứ điều gì về project, dán link Google Docs / GitHub, hoặc kéo thả file vào đây."}
      </div>
      <ul className="-ml-2 mt-5 w-full">
        {list.map((s) => (
          <li key={s.title}>
            <button type="button" onClick={() => onPick(s.text)} className="w-full rounded-md px-2 py-1.5 text-left text-[13.5px] text-muted transition-colors hover:bg-hover hover:text-fg">
              {s.title}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

