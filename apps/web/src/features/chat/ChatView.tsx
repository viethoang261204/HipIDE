/**
 * Chat view for one thread: header, live message list (stick-to-bottom, lazy history),
 * inline approvals, live team-activity strip and the composer.
 */
import "./chat.css";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentProfile, AgentRun, ID, Thread } from "@hipide/shared";
import { AlertTriangle, ArrowDown, Bug, Compass, Eye, FlaskConical, Map as MapIcon, RotateCcw, Sparkles, Square, X } from "lucide-react";
import { rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { useAgents, useApprovals, useRuns, useThread } from "@/stores/data";
import { AgentAvatar, Button, Empty, Spinner, cn, toast } from "@/components/ui";
import { useChatPrefs, useChatStore } from "./store";
import { MessageRow } from "./MessageRow";
import { ApprovalCard, useApprovalShortcuts } from "./ApprovalCard";
import { Composer, type ComposerHandle } from "./Composer";
import { ChatCtx, fmtElapsed } from "./utils";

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

  const approvalMap = useMemo(() => new Map(approvals.map((a) => [a.callId, a] as const)), [approvals]);

  // approvals whose tool_call isn't rendered inline (awaiting-approval) get a standalone card
  const inlineCallIds = useChatStore((s) => {
    const td = s.threads[threadId];
    if (!td) return "";
    const out: string[] = [];
    for (const id of td.ids.slice(-60)) {
      for (const p of td.byId[id]!.parts) if (p.type === "tool_call" && p.status === "awaiting-approval") out.push(p.callId);
    }
    return out.join("\n");
  });
  const looseApprovals = useMemo(() => {
    const inline = new Set(inlineCallIds ? inlineCallIds.split("\n") : []);
    return approvals.filter((a) => !inline.has(a.callId));
  }, [approvals, inlineCallIds]);

  const activeRuns = useMemo(() => runs.filter((r) => ACTIVE.has(r.status)), [runs]);
  const running = activeRuns.length > 0 || thread?.status === "running" || thread?.status === "waiting-approval";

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
            <div ref={contentRef} className="mx-auto w-full max-w-[860px] px-4 pb-6 pt-3">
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
                    className="inline-flex items-center gap-1.5 rounded-full bg-elev px-3 py-1 text-[11.5px] text-muted hover:text-fg"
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
                <MessageRow key={id} threadId={threadId} id={id} prevId={i > 0 ? shownIds[i - 1]! : null} approvals={approvalMap} />
              ))}

              {looseApprovals.length > 0 && (
                <div className="mt-2 space-y-2 pl-10">
                  {looseApprovals.map((a, i) => (
                    <ApprovalCard key={a.id} approval={a} first={i === 0 && a.id === approvals[0]?.id} />
                  ))}
                </div>
              )}
            </div>
          </div>

          {!atBottom && (
            <button
              type="button"
              onClick={() => scrollToBottom(true)}
              className="chat-fade-in absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-elev/95 px-3 py-1.5 text-[12px] text-fg shadow-lg hover:bg-hover"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              {unseen > 0 ? `${unseen} tin nhắn mới` : "Xuống mới nhất"}
            </button>
          )}
        </div>

        <ActivityStrip threadId={threadId} runs={runs} activeRuns={activeRuns} running={running} onStopAll={stopAll} />

        <Composer key={threadId} ref={composerRef} thread={thread} running={running} onStop={stopAll} onSent={() => requestAnimationFrame(() => scrollToBottom())} />

        {dropping && (
          <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent/70 bg-accent/[0.06]">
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
  running,
  onStopAll,
}: {
  threadId: ID;
  runs: AgentRun[];
  activeRuns: AgentRun[];
  running: boolean;
  onStopAll: () => void;
}) {
  const now = useNow(activeRuns.length > 0);
  const [dismissed, setDismissed] = useState<Record<ID, true>>({});
  const failed = useMemo(
    () => runs.filter((r) => r.status === "error" && r.error && !dismissed[r.id] && Date.now() - (r.endedAt ?? r.startedAt) < 5 * 60_000).slice(0, 2),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runs, dismissed, now],
  );
  if (!activeRuns.length && !failed.length && !running) return null;
  return (
    <div className="shrink-0 px-4 pt-1">
      <div className="mx-auto w-full max-w-[860px] space-y-1">
        {failed.map((r) => (
          <FailedRun key={r.id} run={r} onDismiss={() => setDismissed((d) => ({ ...d, [r.id]: true }))} />
        ))}
        {(activeRuns.length > 0 || running) && (
          <div className="chat-fade-in flex items-center gap-2 rounded-xl bg-panel/80 px-2.5 py-1.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
              {activeRuns.length === 0 && (
                <span className="flex items-center gap-1.5 text-[12px] text-muted">
                  <Spinner className="h-3 w-3 border-[1.5px] text-accent" /> <span className="chat-shimmer">Đang xử lý…</span>
                </span>
              )}
              {activeRuns.map((r) => (
                <RunChip key={r.id} threadId={threadId} run={r} now={now} />
              ))}
            </div>
            <Button size="sm" variant="ghost" onClick={onStopAll} title="Dừng tất cả (chat.stop)" className="shrink-0 text-err hover:text-err">
              <Square className="h-3 w-3 fill-current" /> Stop all
            </Button>
          </div>
        )}
      </div>
    </div>
  );
});

function RunChip({ threadId, run, now }: { threadId: ID; run: AgentRun; now: number }) {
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
  const label = waiting ? "chờ bạn duyệt" : queued ? "đang chờ lượt" : run.activity || (task ? task.title : "đang làm việc…");
  return (
    <span className="group inline-flex min-w-0 max-w-full items-center gap-1.5 text-[12px]">
      <span className="relative">
        <AgentAvatar avatar={agent?.avatar ?? "🤖"} color={agent?.color ?? "#555"} size={18} />
        <span
          className={cn(
            "absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-panel",
            waiting ? "bg-warn" : queued ? "bg-faint" : "bg-ok chat-pulse-dot",
          )}
        />
      </span>
      <span className="shrink-0 font-medium text-fg">{agent?.name ?? "Agent"}</span>
      <span className={cn("min-w-0 max-w-[320px] truncate", waiting ? "text-warn" : "text-muted", !waiting && !queued && "chat-shimmer")} title={label}>
        {label}
      </span>
      <span className="shrink-0 font-mono text-[10.5px] text-faint">{fmtElapsed(now - run.startedAt)}</span>
      <button
        type="button"
        onClick={stop}
        disabled={stopping}
        title={`Dừng ${agent?.name ?? "agent"}`}
        className="shrink-0 rounded p-0.5 text-faint opacity-60 hover:bg-err/15 hover:text-err group-hover:opacity-100 disabled:opacity-40"
      >
        {stopping ? <Spinner className="h-3 w-3 border-[1.5px]" /> : <Square className="h-2.5 w-2.5 fill-current" />}
      </button>
    </span>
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
  { icon: Compass, title: "Giải thích codebase", text: "Hãy đọc qua project này và giải thích kiến trúc tổng quan, các module chính và luồng dữ liệu." },
  { icon: Bug, title: "Tìm & sửa bug", text: "Tìm các bug tiềm ẩn hoặc chỗ xử lý lỗi còn thiếu trong project, rồi đề xuất và sửa." },
  { icon: FlaskConical, title: "Viết test", text: "Viết unit test cho các hàm quan trọng nhất chưa có test, và chạy thử." },
  { icon: Sparkles, title: "Refactor", text: "Đề xuất các chỗ nên refactor để code dễ đọc và dễ bảo trì hơn, kèm diff." },
];

const TEAM_SUGGESTIONS = [
  { icon: MapIcon, title: "Lập kế hoạch tính năng", text: "Lập kế hoạch và chia task cho team để xây dựng tính năng: " },
  { icon: Bug, title: "Rà soát toàn bộ", text: "Cả team rà soát project: một người tìm bug, một người review code, một người viết test. Tổng hợp kết quả cho tôi." },
  { icon: FlaskConical, title: "Tăng độ phủ test", text: "Phân tích độ phủ test hiện tại, chia module cho các agent viết test song song." },
  { icon: Compass, title: "Nghiên cứu & đề xuất", text: "Nghiên cứu cách tốt nhất để cải thiện hiệu năng của project và đề xuất kế hoạch." },
];

function EmptyThread({ thread, onPick }: { thread: Thread; onPick: (text: string) => void }) {
  const agents = useAgents();
  const participants = thread.participantAgentIds.map((id) => agents.find((a) => a.id === id)).filter((a): a is AgentProfile => !!a);
  const team = thread.mode === "team";
  const list = team ? TEAM_SUGGESTIONS : SOLO_SUGGESTIONS;
  const main = participants.find((p) => p.id === thread.leadAgentId) ?? participants[0];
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
        {team ? `Team ${participants.length} agent sẵn sàng` : main ? `Chat với ${main.name}` : "Bắt đầu trò chuyện"}
      </div>
      <div className="mt-1 max-w-md text-[12.5px] text-muted">
        {team
          ? `${main ? main.name + " sẽ" : "Lead sẽ"} lập kế hoạch, chia task và giao cho các agent chạy song song. Gõ @ để gọi trực tiếp một agent.`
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

