/**
 * Chat composer: auto-growing textarea, Enter to send / Shift+Enter newline,
 * @mentions (agents + project files), simple /slash commands, paste/drag attachments,
 * URL chips, per-thread draft persistence and (team threads) a "who answers" selector.
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { EFFORTS, type AgentProfile, type Attachment, type ChatMode, type Effort, type ID, type Thread } from "@hipide/shared";
import { ArrowUp, AtSign, Bot, ChartColumn, CircleStop, Download, Eraser, FileDiff, FileText, Gauge, GitCommitHorizontal, KeyRound, ListTodo, MessageSquarePlus, Paperclip, ScanSearch, Settings, Slash, Square, SquareTerminal, Users, User, X } from "lucide-react";
import { rpc, uploadAttachment } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { useAccounts, useAgents, useConnectors, useDataLoaded } from "@/stores/data";
import { AgentAvatar, Button, Spinner, cn, toast } from "@/components/ui";
import { createThread, updateThread } from "@/lib/actions";
import { useChatPrefs } from "./store";
import { Favicon } from "./parts";
import { MODES, ModeMenu, ModelMenu, currentMode, nextMode, useNewChatDefaults } from "./options";
import { exportChat } from "./exportChat";
import { detectUrls, fmtBytes, hostOf, isGoogleUrl } from "./utils";

export interface ComposerHandle {
  focus(): void;
  setText(text: string): void;
  addFiles(files: FileList | File[]): void;
}

interface Chip {
  key: string;
  name: string;
  size: number;
  mime: string;
  previewUrl?: string;
  status: "uploading" | "done" | "error";
  attachment?: Attachment;
  error?: string;
}

type Suggestion =
  | { kind: "agent"; agent: AgentProfile; participant: boolean }
  | { kind: "file"; path: string }
  | { kind: "command"; name: string; hint: string; icon: typeof Users };

interface Token {
  kind: "mention" | "slash";
  query: string;
  start: number;
  end: number;
}

function activeToken(text: string, caret: number): Token | null {
  const before = text.slice(0, caret);
  const slash = /^\/([\w-]*)$/.exec(before);
  if (slash) return { kind: "slash", query: slash[1]!.toLowerCase(), start: 0, end: caret };
  const m = /(?:^|[\s(])@([^\s@]*)$/.exec(before);
  if (m) return { kind: "mention", query: m[1]!, start: caret - m[1]!.length - 1, end: caret };
  return null;
}

const MAX_FILE = 25 * 1024 * 1024;

export function Composer({
  thread,
  running,
  onSent,
  onStop,
  ref,
}: {
  thread: Thread;
  running: boolean;
  onSent?: () => void;
  onStop?: () => void;
  ref?: Ref<ComposerHandle>;
}) {
  const threadId = thread.id;
  const projectId = thread.projectId;
  const draft = useChatPrefs((s) => s.drafts[threadId] ?? "");
  const setDraft = useChatPrefs((s) => s.setDraft);
  const target = useChatPrefs((s) => s.target[threadId] ?? "all");
  const setTarget = useChatPrefs((s) => s.setTarget);
  const clearView = useChatPrefs((s) => s.clearView);
  const agents = useAgents();
  const accounts = useAccounts();
  const connectors = useConnectors();
  const loaded = useDataLoaded();
  const openSettings = useApp((s) => s.openSettings);
  const openSide = useApp((s) => s.openSide);

  const [text, setTextState] = useState(draft);
  const [chips, setChips] = useState<Chip[]>([]);
  const [mentioned, setMentioned] = useState<Record<ID, string>>({});
  const [token, setToken] = useState<Token | null>(null);
  const [sel, setSel] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastSent = useRef<string>("");
  const composing = useRef(false);

  // ── thread switch: load draft, reset local state ──
  useEffect(() => {
    setTextState(useChatPrefs.getState().drafts[threadId] ?? "");
    setChips((prev) => {
      prev.forEach((c) => c.previewUrl && URL.revokeObjectURL(c.previewUrl));
      return [];
    });
    setMentioned({});
    setToken(null);
    requestAnimationFrame(() => taRef.current?.focus());
  }, [threadId]);

  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  useEffect(() => () => chipsRef.current.forEach((c) => c.previewUrl && URL.revokeObjectURL(c.previewUrl)), []);

  // ── draft persistence (debounced; flushed on unmount / thread switch) ──
  const textRef = useRef(text);
  textRef.current = text;
  useEffect(() => () => useChatPrefs.getState().setDraft(threadId, textRef.current), [threadId]);
  useEffect(() => {
    const t = setTimeout(() => setDraft(threadId, text), 250);
    return () => clearTimeout(t);
  }, [text, threadId, setDraft]);

  // ── auto-grow ──
  // Height depends on width too: a panel that is still opening is almost 0px wide, where the
  // placeholder wraps into many lines. So measure again whenever the width changes.
  const fit = useCallback(() => {
    const ta = taRef.current;
    if (!ta || ta.clientWidth === 0) return;
    // "auto", not "0px": the reduced-motion CSS animates px-to-px changes, so 0px would still measure the old height.
    ta.style.height = "auto";
    const max = Math.max(160, Math.round(window.innerHeight * 0.4));
    const full = ta.scrollHeight;
    ta.style.height = Math.min(max, full) + "px";
    ta.style.overflowY = full > max ? "auto" : "hidden";
  }, []);
  useLayoutEffect(fit, [text, thread.mode, fit]);
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    let width = ta.clientWidth;
    const ro = new ResizeObserver(() => {
      if (ta.clientWidth === width) return;
      width = ta.clientWidth;
      fit();
    });
    ro.observe(ta);
    window.addEventListener("resize", fit);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [fit]);

  const setText = useCallback((t: string) => {
    setTextState(t);
    setToken(null);
  }, []);

  // ── attachments ──
  const addFiles = useCallback((list: FileList | File[]) => {
    const arr = Array.from(list);
    for (const file of arr) {
      if (file.size > MAX_FILE) {
        toast.error(`${file.name} quá lớn`, { description: `Tối đa ${fmtBytes(MAX_FILE)}` });
        continue;
      }
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const chip: Chip = {
        key,
        name: file.name || "pasted-file",
        size: file.size,
        mime: file.type || "application/octet-stream",
        previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
        status: "uploading",
      };
      setChips((c) => [...c, chip]);
      uploadAttachment(file).then(
        (att) => setChips((c) => c.map((x) => (x.key === key ? { ...x, status: "done", attachment: att } : x))),
        (e) => setChips((c) => c.map((x) => (x.key === key ? { ...x, status: "error", error: (e as Error).message } : x))),
      );
    }
  }, []);

  const removeChip = (key: string) =>
    setChips((c) => {
      const chip = c.find((x) => x.key === key);
      if (chip?.previewUrl) URL.revokeObjectURL(chip.previewUrl);
      return c.filter((x) => x.key !== key);
    });

  useImperativeHandle(
    ref,
    () => ({
      focus: () => taRef.current?.focus(),
      setText: (t: string) => {
        setText(t);
        requestAnimationFrame(() => {
          const ta = taRef.current;
          if (!ta) return;
          ta.focus();
          ta.setSelectionRange(t.length, t.length);
        });
      },
      addFiles,
    }),
    [addFiles, setText],
  );

  // ── participants / who answers ──
  const participants = useMemo(
    () => thread.participantAgentIds.map((id) => agents.find((a) => a.id === id)).filter((a): a is AgentProfile => !!a),
    [thread.participantAgentIds, agents],
  );
  const isTeam = thread.mode === "team";
  const effectiveTarget = participants.some((p) => p.id === target) ? target : "all";

  // ── mode, effort, model ──
  const answering = participants[0];
  const mode = currentMode(thread.chatMode, answering);
  const [menu, setMenu] = useState<"mode" | "model" | null>(null);
  const setMode = useCallback(
    (chatMode: ChatMode) => {
      useNewChatDefaults.getState().remember({ chatMode });
      void updateThread(threadId, { chatMode });
    },
    [threadId],
  );
  const setEffort = useCallback(
    (effort: Effort | null) => {
      useNewChatDefaults.getState().remember({ effort });
      void updateThread(threadId, { effort });
    },
    [threadId],
  );
  const pickModel = (agentId: ID, model: string | null) => {
    if (isTeam) void rpc("agents.update", { id: agentId, patch: { model } }).catch((e) => toast.error("Không đổi được model", { description: (e as Error).message }));
    else void updateThread(threadId, { model, ...(agentId === answering?.id ? {} : { participantAgentIds: [agentId] }) });
  };
  const write = useCallback((t: string) => {
    setTextState(t);
    setToken(null);
    requestAnimationFrame(() => taRef.current?.focus());
  }, []);

  // ── commands ──
  const commands = useMemo(
    () => [
      ...MODES.map((m) => ({ name: m.id, hint: `${m.label}: ${m.desc.charAt(0).toLowerCase()}${m.desc.slice(1)}`, icon: m.icon, run: () => setMode(m.id) })),
      { name: "mode", hint: "Chọn mode và effort", icon: Gauge, run: () => setMenu("mode") },
      { name: "model", hint: "Chọn model", icon: Bot, run: () => setMenu("model") },
      ...EFFORTS.map((e) => ({ name: `effort-${e}`, hint: `Đặt effort ${e}`, icon: Gauge, run: () => setEffort(e) })),
      { name: "usage", hint: "Bảng usage: token, giá, hạn mức gói", icon: ChartColumn, run: () => openSettings("usage") },
      { name: "review", hint: "Soạn yêu cầu review các thay đổi chưa commit", icon: ScanSearch, run: () => write("Review các thay đổi chưa commit trong project (git diff): tìm bug, lỗi bảo mật và chỗ xử lý thiếu. Nêu từng điểm kèm file và dòng, chưa sửa gì.") },
      { name: "commit", hint: "Soạn yêu cầu commit", icon: GitCommitHorizontal, run: () => write("Xem các thay đổi chưa commit, viết commit message ngắn gọn đúng kiểu của repo này rồi commit. Đừng push.") },
      { name: "init", hint: "Soạn yêu cầu viết AGENTS.md cho project", icon: FileText, run: () => write("Đọc project này rồi viết AGENTS.md: cách chạy, build, test, cấu trúc thư mục và các quy ước cần biết. Ngắn gọn, chỉ ghi điều đã kiểm tra trong code.") },
      { name: "diff", hint: "Xem thay đổi trong Source control", icon: FileDiff, run: () => openSide("git") },
      { name: "terminal", hint: "Ẩn hoặc hiện terminal", icon: SquareTerminal, run: () => useApp.getState().toggleBottomPanel() },
      { name: "export", hint: "Lưu chat thành file Markdown", icon: Download, run: () => void exportChat(thread) },
      { name: "clear", hint: "Ẩn tin nhắn cũ khỏi màn hình (không xoá)", icon: Eraser, run: () => clearView(threadId, Date.now()) },
      { name: "stop", hint: "Dừng tất cả agent đang chạy", icon: CircleStop, run: () => onStop?.() },
      { name: "new", hint: "Tạo cuộc trò chuyện mới", icon: MessageSquarePlus, run: () => void createThread({ projectId, mode: thread.mode }) },
      { name: "team", hint: "Chuyển sang chat nhóm, cả nhóm cùng trả lời", icon: Users, run: () => void updateThread(threadId, { mode: "team" }) },
      { name: "solo", hint: "Chuyển sang chế độ một agent", icon: User, run: () => void updateThread(threadId, { mode: "solo" }) },
      { name: "tasks", hint: "Mở bảng task", icon: ListTodo, run: () => openSide("tasks") },
      { name: "agents", hint: "Mở bảng agent", icon: Users, run: () => openSide("agents") },
      { name: "settings", hint: "Mở cài đặt tài khoản AI", icon: Settings, run: () => openSettings("accounts") },
    ],
    [clearView, threadId, onStop, projectId, thread, openSide, openSettings, setMode, setEffort, write],
  );

  // ── file search for @mentions (debounced) ──
  const mentionQuery = token?.kind === "mention" ? token.query : null;
  useEffect(() => {
    if (mentionQuery == null || mentionQuery.length < 1) {
      setFiles([]);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      rpc("fs.findFiles", { projectId, query: mentionQuery, limit: 8 })
        .then((r) => !cancelled && setFiles(r))
        .catch(() => !cancelled && setFiles([]));
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [mentionQuery, projectId]);

  const suggestions: Suggestion[] = useMemo(() => {
    if (!token) return [];
    if (token.kind === "slash") {
      return commands.filter((c) => c.name.startsWith(token.query)).map((c) => ({ kind: "command" as const, name: c.name, hint: c.hint, icon: c.icon }));
    }
    const q = token.query.toLowerCase();
    const pool = agents.filter((a) => a.enabled);
    const ag = pool
      .filter((a) => !q || a.name.toLowerCase().includes(q) || a.role.includes(q))
      .map((a) => ({ kind: "agent" as const, agent: a, participant: thread.participantAgentIds.includes(a.id) }))
      .sort((a, b) => Number(b.participant) - Number(a.participant) || Number(b.agent.name.toLowerCase().startsWith(q)) - Number(a.agent.name.toLowerCase().startsWith(q)))
      .slice(0, 6);
    return [...ag, ...files.map((path) => ({ kind: "file" as const, path }))];
  }, [token, commands, agents, files, thread.participantAgentIds]);

  useEffect(() => setSel(0), [token?.kind, token?.query]);

  const updateToken = () => {
    const ta = taRef.current;
    if (!ta) return;
    setToken(ta.selectionStart === ta.selectionEnd ? activeToken(ta.value, ta.selectionStart) : null);
  };

  const replaceToken = (insert: string) => {
    if (!token) return;
    const next = text.slice(0, token.start) + insert + text.slice(token.end);
    const caret = token.start + insert.length;
    setTextState(next);
    setToken(null);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(caret, caret);
    });
  };

  const pick = (s: Suggestion) => {
    if (s.kind === "command") {
      const cmd = commands.find((c) => c.name === s.name);
      setText("");
      cmd?.run();
      return;
    }
    if (s.kind === "agent") {
      setMentioned((m) => ({ ...m, [s.agent.id]: s.agent.name }));
      replaceToken(`@${s.agent.name} `);
      return;
    }
    replaceToken(`@${s.path} `);
  };

  // ── send ──
  const uploading = chips.some((c) => c.status === "uploading");
  const urls = useMemo(() => detectUrls(text), [text]);
  const canSend = !sending && !uploading && (text.trim().length > 0 || chips.some((c) => c.status === "done"));

  const send = async () => {
    if (!canSend) return;
    const body = text.trim();
    const exact = /^\/([\w-]+)$/.exec(body);
    if (exact && !chips.length) {
      const cmd = commands.find((c) => c.name === exact[1]!.toLowerCase());
      if (cmd) {
        setText("");
        cmd.run();
        return;
      }
    }
    const mentionIds = new Set<ID>();
    for (const [id, name] of Object.entries(mentioned)) if (body.includes(`@${name}`)) mentionIds.add(id);
    if (isTeam && effectiveTarget !== "all") mentionIds.add(effectiveTarget);
    const doneChips = chips.filter((c) => c.status === "done" && c.attachment);
    const prevChips = chips;
    setSending(true);
    setTextState("");
    setDraft(threadId, "");
    setChips([]);
    setMentioned({});
    setToken(null);
    try {
      await rpc("chat.send", {
        threadId,
        text: body,
        attachmentIds: doneChips.length ? doneChips.map((c) => c.attachment!.id) : undefined,
        mentionAgentIds: mentionIds.size ? [...mentionIds] : undefined,
        links: urls.length ? urls : undefined,
      });
      lastSent.current = body;
      prevChips.forEach((c) => c.previewUrl && URL.revokeObjectURL(c.previewUrl));
      onSent?.();
    } catch (e) {
      // restore so nothing is lost
      setTextState((cur) => cur || body);
      setChips((cur) => (cur.length ? cur : prevChips));
      toast.error("Không gửi được tin nhắn", { description: (e as Error).message });
    } finally {
      setSending(false);
      requestAnimationFrame(() => taRef.current?.focus());
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing) return;
    if (token && suggestions.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(suggestions[Math.min(sel, suggestions.length - 1)]!);
        return;
      }
    }
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      setMode(nextMode(mode));
      return;
    }
    if (e.key === "Escape") {
      if (token) setToken(null);
      else if (running) onStop?.();
      else return;
      e.preventDefault();
      return;
    }
    if (e.key === "ArrowUp" && !text && lastSent.current) {
      e.preventDefault();
      setText(lastSent.current);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      void send();
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const fs = Array.from(e.clipboardData.files);
    if (fs.length) {
      e.preventDefault();
      addFiles(fs);
    }
  };

  // ── account state ──
  const noAccount = loaded && accounts.length === 0;
  const noneConnected = loaded && accounts.length > 0 && !accounts.some((a) => a.status === "connected");
  const hasGoogle = connectors.some((c) => c.kind === "google" && c.enabled && c.status !== "error");

  return (
    <div className="px-5 pb-3 pt-1">
      <div className="mx-auto w-full max-w-[820px]">
        {noAccount && (
          <div className="mb-2 flex items-center gap-3 rounded-xl border border-transparent bg-elev px-3 py-2.5">
            <KeyRound className="h-4 w-4 shrink-0 text-clay" />
            <div className="min-w-0 flex-1 text-[12.5px]">
              <div className="font-medium text-fg">Chưa có tài khoản AI nào</div>
              <div className="text-muted">Kết nối Claude / ChatGPT / Gemini bằng tài khoản của bạn hoặc dán API key để agent có thể trả lời.</div>
            </div>
            <Button size="sm" variant="primary" onClick={() => openSettings("accounts")}>
              Kết nối tài khoản
            </Button>
          </div>
        )}
        {noneConnected && (
          <button
            type="button"
            onClick={() => openSettings("accounts")}
            className="mb-1.5 flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[11.5px] text-warn hover:bg-warn/5"
          >
            <KeyRound className="h-3.5 w-3.5" /> Không có tài khoản AI nào đang kết nối — kiểm tra trong Settings → Accounts
          </button>
        )}

        <div
          className={cn(
            "relative rounded-xl border bg-elev focus-within:border-clay",
            dragOver ? "border-clay border-dashed" : "border-line",
          )}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            setDragOver(false);
            if (e.dataTransfer.files.length) {
              e.preventDefault();
              e.stopPropagation();
              addFiles(e.dataTransfer.files);
            }
          }}
        >
          {/* suggestions popup */}
          {token && suggestions.length > 0 && (
            <div className="chat-fade-in absolute bottom-full left-2 right-2 z-20 mb-1.5 max-h-72 overflow-auto rounded-xl border border-line bg-panel p-1 shadow-2xl chat-scroll">
              {suggestions.map((s, i) => {
                const active = i === sel;
                const key = s.kind === "agent" ? `a:${s.agent.id}` : s.kind === "file" ? `f:${s.path}` : `c:${s.name}`;
                const showHeader = i === 0 || suggestions[i - 1]!.kind !== s.kind;
                return (
                  <div key={key}>
                    {showHeader && (
                      <div className="px-2 pb-0.5 pt-1 text-[10px] font-medium text-faint">
                        {s.kind === "agent" ? "Agents" : s.kind === "file" ? "Files" : "Commands"}
                      </div>
                    )}
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        pick(s);
                      }}
                      onMouseEnter={() => setSel(i)}
                      className={cn("flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px]", active ? "bg-hover text-fg" : "text-muted")}
                    >
                      {s.kind === "agent" && (
                        <>
                          <AgentAvatar avatar={s.agent.avatar} color={s.agent.color} size={18} />
                          <span className="font-medium text-fg">{s.agent.name}</span>
                          {!s.participant && <span className="ml-auto text-[10.5px] text-faint">ngoài nhóm</span>}
                        </>
                      )}
                      {s.kind === "file" && (
                        <>
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted" />
                          <span className="truncate font-mono text-[12px] text-fg">{s.path}</span>
                        </>
                      )}
                      {s.kind === "command" && (
                        <>
                          <s.icon className="h-3.5 w-3.5 shrink-0 text-clay" />
                          <span className="font-mono text-fg">/{s.name}</span>
                          <span className="truncate text-[11.5px] text-faint">{s.hint}</span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* attachment + url chips */}
          {(chips.length > 0 || urls.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {chips.map((c) => (
                <div
                  key={c.key}
                  className={cn(
                    "group relative flex max-w-[240px] items-center gap-2 overflow-hidden rounded-lg border bg-elev pr-6 text-[11.5px]",
                    c.status === "error" ? "border-err/40" : "border-line",
                    c.previewUrl ? "pl-0" : "pl-2",
                  )}
                  title={c.error ?? `${c.name} · ${fmtBytes(c.size)}`}
                >
                  {c.previewUrl ? (
                    <img src={c.previewUrl} alt="" className="h-9 w-9 object-cover" />
                  ) : (
                    <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted" />
                  )}
                  <div className="min-w-0 py-1">
                    <div className="truncate text-fg">{c.name}</div>
                    <div className={cn("text-[10.5px]", c.status === "error" ? "text-err" : "text-faint")}>
                      {c.status === "uploading" ? "Đang tải lên…" : c.status === "error" ? "Lỗi tải lên" : fmtBytes(c.size)}
                    </div>
                  </div>
                  {c.status === "uploading" && <Spinner className="h-3 w-3 shrink-0 border-[1.5px] text-clay" />}
                  <button
                    type="button"
                    onClick={() => removeChip(c.key)}
                    className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:bg-hover hover:text-fg"
                    title="Bỏ"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {urls.map((u) => {
                const google = isGoogleUrl(u);
                const warn = google && !hasGoogle;
                return (
                  <button
                    type="button"
                    key={u}
                    onClick={() => warn && openSettings("connectors")}
                    className={cn(
                      "flex max-w-[260px] items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px]",
                      warn ? "border-warn/40 bg-warn/5 text-warn" : "border-transparent bg-elev text-muted",
                      !warn && "cursor-default",
                    )}
                    title={warn ? "Chưa kết nối tài khoản Google — bấm để thêm connector" : `Nội dung link sẽ được đọc và gửi kèm cho agent: ${u}`}
                  >
                    <Favicon url={u} />
                    <span className="truncate">{hostOf(u)}</span>
                    {warn && <span className="shrink-0">· cần Google</span>}
                  </button>
                );
              })}
            </div>
          )}

          <textarea
            ref={taRef}
            data-composer=""
            aria-label="Tin nhắn"
            value={text}
            rows={1}
            onChange={(e) => {
              setTextState(e.target.value);
              const caret = e.target.selectionStart;
              setToken(e.target.selectionStart === e.target.selectionEnd ? activeToken(e.target.value, caret) : null);
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(e) => (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") && updateToken()}
            onClick={updateToken}
            onBlur={() => setTimeout(() => setToken(null), 120)}
            onPaste={onPaste}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={() => (composing.current = false)}
            placeholder={
              isTeam
                ? "Nhắn cho cả nhóm, @ để gọi riêng, / để xem lệnh"
                : `Nhắn cho ${participants[0]?.name ?? "agent"}, @ để nhắc file, / để xem lệnh`
            }
            className="block w-full resize-none bg-transparent transition-none px-3 pb-1 pt-2.5 text-[13px] leading-relaxed text-fg outline-none placeholder:text-faint"
            spellCheck={false}
          />

          <div className="flex min-w-0 items-center gap-0.5 px-1.5 pb-1.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) addFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <Button size="icon" variant="ghost" title="Đính kèm file (hoặc dán / kéo thả)" onClick={() => fileInputRef.current?.click()} className="h-[26px] w-[26px]">
              <Paperclip className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-[26px] w-[26px]"
              title="Nhắc agent hoặc file (@)"
              onClick={() => {
                const ta = taRef.current;
                const pos = ta?.selectionStart ?? text.length;
                const pre = text.slice(0, pos);
                const ins = pre && !/\s$/.test(pre) ? " @" : "@";
                const next = pre + ins + text.slice(pos);
                setTextState(next);
                const caret = pos + ins.length;
                setToken({ kind: "mention", query: "", start: caret - 1, end: caret });
                requestAnimationFrame(() => {
                  ta?.focus();
                  ta?.setSelectionRange(caret, caret);
                });
              }}
            >
              <AtSign className="h-4 w-4" />
            </Button>

            <Button size="icon" variant="ghost" title="Lệnh (/)" onClick={() => {
              write("/");
              setToken({ kind: "slash", query: "", start: 0, end: 1 });
            }} disabled={!!text} className="h-[26px] w-[26px]">
              <Slash className="h-3.5 w-3.5" />
            </Button>
            <ModelMenu
              members={isTeam ? participants : agents.filter((a) => a.enabled || a.id === answering?.id)}
              agent={answering}
              model={thread.model}
              effort={thread.effort}
              team={isTeam}
              open={menu === "model"}
              onOpenChange={(o) => setMenu(o ? "model" : null)}
              onPick={pickModel}
            />
            {isTeam && participants.length > 0 && (
              <select
                value={effectiveTarget}
                aria-label="Ai trả lời"
                title="Ai trả lời tin này"
                onChange={(e) => setTarget(threadId, e.target.value)}
                className="h-[26px] min-w-0 max-w-[150px] rounded-md bg-transparent px-1 text-[12px] text-muted outline-none hover:bg-hover hover:text-fg [&>option]:bg-panel"
              >
                <option value="all">Cả nhóm trả lời</option>
                {participants.map((p) => (
                  <option key={p.id} value={p.id}>
                    Chỉ {p.name}
                  </option>
                ))}
              </select>
            )}
            <span className="flex-1" />
            {uploading && <span className="text-[12px] text-muted">Đang tải file…</span>}
            <ModeMenu mode={mode} effort={thread.effort} open={menu === "mode"} onOpenChange={(o) => setMenu(o ? "mode" : null)} onMode={setMode} onEffort={setEffort} />
            {running && !canSend ? (
              <Button size="icon" variant="primary" onClick={onStop} title="Dừng (Esc)" aria-label="Dừng" className="h-[26px] w-[26px]">
                <Square className="h-3 w-3 fill-current" />
              </Button>
            ) : (
              <Button size="icon" variant="primary" disabled={!canSend} loading={sending} onClick={() => void send()} title={running ? "Gửi thêm, agent đọc khi xong lượt này" : "Gửi (Enter)"} aria-label="Gửi" className="h-[26px] w-[26px]">
                {!sending && <ArrowUp className="h-4 w-4" />}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
