import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Plus,
  RefreshCw,
  Undo2,
} from "lucide-react";
import type { GitCommit, GitFileStatus, GitStatus, ID } from "@hipide/shared";
import { onReconnect, rpc, useEvent } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { Badge, Button, Empty, Modal, Spinner, Textarea, cn, toast } from "@/components/ui";

type Group = "staged" | "changes" | "untracked";

interface Entry {
  path: string;
  code: string;
  group: Group;
}

const ch = (s: string | undefined) => (s ?? "").trim();

function classify(files: GitFileStatus[]): Record<Group, Entry[]> {
  const out: Record<Group, Entry[]> = { staged: [], changes: [], untracked: [] };
  for (const f of files) {
    const i = ch(f.index);
    const w = ch(f.workingDir);
    if (i === "?" || w === "?") {
      out.untracked.push({ path: f.path, code: "U", group: "untracked" });
      continue;
    }
    if (i === "!" || w === "!") continue;
    if (i) out.staged.push({ path: f.path, code: i, group: "staged" });
    if (w) out.changes.push({ path: f.path, code: w, group: "changes" });
  }
  for (const k of Object.keys(out) as Group[]) out[k].sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

const CODE_TONE: Record<string, string> = {
  M: "text-warn",
  A: "text-ok",
  U: "text-ok",
  D: "text-err",
  R: "text-accent-2",
  C: "text-accent-2",
};

function errMsg(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function relTime(date: string) {
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) return date;
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "vừa xong";
  if (s < 3600) return `${Math.floor(s / 60)} phút`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} ngày`;
  return new Date(t).toLocaleDateString();
}

export function GitPanel() {
  const projectId = useApp((s) => s.projectId);
  if (!projectId) {
    return (
      <Empty icon={<GitBranch className="h-6 w-6" />} title="Chưa chọn project">
        Chọn một project để xem trạng thái git.
      </Empty>
    );
  }
  return <GitPanelInner key={projectId} projectId={projectId} />;
}

function GitPanelInner({ projectId }: { projectId: ID }) {
  const openFile = useApp((s) => s.openFile);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [log, setLog] = useState<GitCommit[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [confirm, setConfirm] = useState<{ title: string; body: ReactNode; action: string; run: () => Promise<void> } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setRefreshing(true);
    try {
      const st = await rpc("git.status", { projectId });
      if (my !== seq.current) return;
      setStatus(st);
      setError(null);
      if (st.isRepo) {
        const l = await rpc("git.log", { projectId, limit: 30 }).catch(() => [] as GitCommit[]);
        if (my === seq.current) setLog(l);
      } else setLog([]);
    } catch (e) {
      if (my === seq.current) setError(errMsg(e));
    } finally {
      if (my === seq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [projectId]);

  const scheduleLoad = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), 250);
  }, [load]);

  useEffect(() => {
    void load();
    const off = onReconnect(() => void load());
    const onFocus = () => scheduleLoad();
    window.addEventListener("focus", onFocus);
    return () => {
      off();
      window.removeEventListener("focus", onFocus);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load, scheduleLoad]);

  useEvent("git.changed", (d) => d.projectId === projectId && scheduleLoad());
  useEvent("fs.changed", (d) => d.projectId === projectId && scheduleLoad());

  const groups = useMemo(() => classify(status?.files ?? []), [status]);
  const changeCount = groups.changes.length + groups.untracked.length;

  const run = async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key);
    try {
      await fn();
      if (okMsg) toast.success(okMsg);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
      void load();
    }
  };

  const stage = (paths: string[]) => run("stage", () => rpc("git.stage", { projectId, paths }));
  const unstage = (paths: string[]) => run("unstage", () => rpc("git.unstage", { projectId, paths }));
  const discard = (paths: string[], untracked: boolean) =>
    setConfirm({
      title: untracked ? "Xoá file chưa theo dõi?" : "Huỷ bỏ thay đổi?",
      body: (
        <div className="space-y-2 text-[13px]">
          <p className="text-muted">
            {untracked
              ? "Các file sau sẽ bị xoá khỏi ổ đĩa. Không thể hoàn tác."
              : "Mọi thay đổi chưa commit của các file sau sẽ mất. Không thể hoàn tác."}
          </p>
          <ul className="max-h-48 overflow-auto rounded-lg border border-line bg-bg p-2 font-mono text-xs">
            {paths.slice(0, 50).map((p) => (
              <li key={p} className="truncate">
                {p}
              </li>
            ))}
            {paths.length > 50 && <li className="text-faint">… và {paths.length - 50} file khác</li>}
          </ul>
        </div>
      ),
      action: untracked ? "Xoá" : "Huỷ thay đổi",
      run: () => run("discard", () => rpc("git.discard", { projectId, paths })),
    });

  const doCommit = async (stageAllFirst: boolean) => {
    const msg = message.trim();
    if (!msg) {
      toast.error("Hãy nhập commit message");
      return;
    }
    setCommitting(true);
    try {
      if (stageAllFirst) {
        await rpc("git.stage", { projectId, paths: [...groups.changes, ...groups.untracked].map((e) => e.path) });
      }
      const { hash } = await rpc("git.commit", { projectId, message: msg });
      setMessage("");
      toast.success(`Đã commit ${hash.slice(0, 7)}`);
    } catch (e) {
      toast.error(`Commit thất bại: ${errMsg(e)}`);
    } finally {
      setCommitting(false);
      void load();
    }
  };

  const commit = () => {
    if (committing) return;
    if (!message.trim()) {
      toast.error("Hãy nhập commit message");
      return;
    }
    if (groups.staged.length === 0) {
      if (changeCount === 0) {
        toast.info("Không có gì để commit");
        return;
      }
      setConfirm({
        title: "Chưa có file nào được stage",
        body: <p className="text-[13px] text-muted">Stage tất cả {changeCount} thay đổi và commit luôn?</p>,
        action: "Stage tất cả & commit",
        run: () => doCommit(true),
      });
      return;
    }
    void doCommit(false);
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  }

  if (error && !status) {
    return (
      <Empty icon={<GitBranch className="h-6 w-6" />} title="Không đọc được trạng thái git">
        <div className="mb-2 break-words">{error}</div>
        <Button size="sm" onClick={() => void load()}>
          <RefreshCw className="h-3.5 w-3.5" /> Thử lại
        </Button>
      </Empty>
    );
  }

  if (status && !status.isRepo) {
    return (
      <Empty icon={<GitBranch className="h-6 w-6" />} title="Thư mục chưa phải git repository">
        <div className="mb-3">Khởi tạo repository để theo dõi thay đổi của các agent và commit.</div>
        <Button
          variant="primary"
          size="sm"
          loading={busy === "init"}
          onClick={() => run("init", () => rpc("git.init", { projectId }), "Đã khởi tạo repository")}
        >
          <GitBranch className="h-3.5 w-3.5" /> Initialize repository
        </Button>
      </Empty>
    );
  }

  const toggle = (k: string) => setCollapsed((c) => ({ ...c, [k]: !c[k] }));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* header */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3">
        <GitBranch className="h-3.5 w-3.5 text-accent" />
        <span className="truncate text-xs font-semibold" title={status?.branch ?? ""}>
          {status?.branch ?? "(detached)"}
        </span>
        {!!status?.ahead && (
          <Badge tone="accent" className="px-1">
            <ArrowUp className="h-3 w-3" />
            {status.ahead}
          </Badge>
        )}
        {!!status?.behind && (
          <Badge tone="warn" className="px-1">
            <ArrowDown className="h-3 w-3" />
            {status.behind}
          </Badge>
        )}
        <div className="flex-1" />
        <Button size="icon" variant="ghost" title="Làm mới" onClick={() => void load()}>
          <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
        </Button>
      </div>

      {/* commit box */}
      <div className="shrink-0 space-y-2 border-b border-line p-2.5">
        <Textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              commit();
            }
          }}
          rows={Math.min(6, Math.max(2, message.split("\n").length))}
          placeholder={`Commit message (Ctrl+Enter để commit trên "${status?.branch ?? "HEAD"}")`}
          className="resize-none font-sans text-xs"
        />
        <Button variant="primary" size="sm" className="w-full" loading={committing} onClick={commit} disabled={!message.trim()}>
          <Check className="h-3.5 w-3.5" />
          {groups.staged.length > 0 ? `Commit ${groups.staged.length} file` : changeCount > 0 ? "Commit tất cả" : "Commit"}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {groups.staged.length === 0 && changeCount === 0 && (
          <div className="px-3 py-4 text-center text-xs text-muted">Không có thay đổi nào. Working tree sạch.</div>
        )}
        <Section
          title="Staged"
          entries={groups.staged}
          collapsed={!!collapsed.staged}
          onToggle={() => toggle("staged")}
          actions={
            <IconBtn title="Unstage tất cả" onClick={() => unstage(groups.staged.map((e) => e.path))} disabled={!!busy}>
              <Minus className="h-3.5 w-3.5" />
            </IconBtn>
          }
          renderActions={(e) => (
            <IconBtn title="Unstage" onClick={() => unstage([e.path])} disabled={!!busy}>
              <Minus className="h-3.5 w-3.5" />
            </IconBtn>
          )}
          onOpen={(e) => openFile(e.path, { diff: e.code !== "D" })}
        />
        <Section
          title="Changes"
          entries={groups.changes}
          collapsed={!!collapsed.changes}
          onToggle={() => toggle("changes")}
          actions={
            <>
              <IconBtn title="Huỷ tất cả thay đổi" onClick={() => discard(groups.changes.map((e) => e.path), false)} disabled={!!busy}>
                <Undo2 className="h-3.5 w-3.5" />
              </IconBtn>
              <IconBtn title="Stage tất cả" onClick={() => stage(groups.changes.map((e) => e.path))} disabled={!!busy}>
                <Plus className="h-3.5 w-3.5" />
              </IconBtn>
            </>
          }
          renderActions={(e) => (
            <>
              <IconBtn title="Huỷ thay đổi" onClick={() => discard([e.path], false)} disabled={!!busy}>
                <Undo2 className="h-3.5 w-3.5" />
              </IconBtn>
              <IconBtn title="Stage" onClick={() => stage([e.path])} disabled={!!busy}>
                <Plus className="h-3.5 w-3.5" />
              </IconBtn>
            </>
          )}
          onOpen={(e) => openFile(e.path, { diff: e.code !== "D" })}
        />
        <Section
          title="Untracked"
          entries={groups.untracked}
          collapsed={!!collapsed.untracked}
          onToggle={() => toggle("untracked")}
          actions={
            <>
              <IconBtn title="Xoá tất cả file chưa theo dõi" onClick={() => discard(groups.untracked.map((e) => e.path), true)} disabled={!!busy}>
                <Undo2 className="h-3.5 w-3.5" />
              </IconBtn>
              <IconBtn title="Stage tất cả" onClick={() => stage(groups.untracked.map((e) => e.path))} disabled={!!busy}>
                <Plus className="h-3.5 w-3.5" />
              </IconBtn>
            </>
          }
          renderActions={(e) => (
            <>
              <IconBtn title="Xoá file" onClick={() => discard([e.path], true)} disabled={!!busy}>
                <Undo2 className="h-3.5 w-3.5" />
              </IconBtn>
              <IconBtn title="Stage" onClick={() => stage([e.path])} disabled={!!busy}>
                <Plus className="h-3.5 w-3.5" />
              </IconBtn>
            </>
          )}
          onOpen={(e) => openFile(e.path)}
        />

        {/* recent commits */}
        <div className="mt-2 border-t border-line pt-1">
          <button
            onClick={() => toggle("log")}
            className="flex h-7 w-full items-center gap-1 px-2 text-[11px] font-semibold uppercase tracking-wide text-muted hover:text-fg"
          >
            {collapsed.log ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            Commits gần đây
            <span className="ml-1 font-normal text-faint">{log.length || ""}</span>
          </button>
          {!collapsed.log &&
            (log.length === 0 ? (
              <div className="px-3 py-2 text-xs text-faint">Chưa có commit nào.</div>
            ) : (
              log.map((c) => (
                <div key={c.hash} className="group flex items-start gap-2 px-3 py-1.5 hover:bg-hover" title={`${c.hash}\n${c.author}\n${c.date}\n\n${c.message}`}>
                  <GitCommitHorizontal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs text-fg">{c.message.split("\n")[0]}</div>
                    <div className="flex gap-2 text-[11px] text-faint">
                      <span className="font-mono">{c.hash.slice(0, 7)}</span>
                      <span className="truncate">{c.author}</span>
                      <span className="ml-auto shrink-0">{relTime(c.date)}</span>
                    </div>
                  </div>
                </div>
              ))
            ))}
        </div>
      </div>

      <Modal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={confirm?.title}
        width={440}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
              Huỷ
            </Button>
            <Button
              size="sm"
              variant={confirm?.action.startsWith("Stage") ? "primary" : "danger"}
              autoFocus
              onClick={() => {
                const c = confirm;
                setConfirm(null);
                void c?.run();
              }}
            >
              {confirm?.action}
            </Button>
          </>
        }
      >
        {confirm?.body}
      </Modal>
    </div>
  );
}

function IconBtn({ children, title, onClick, disabled }: { children: ReactNode; title: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      title={title}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="flex h-5 w-5 items-center justify-center rounded text-muted hover:bg-elev hover:text-fg disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function Section({
  title,
  entries,
  collapsed,
  onToggle,
  actions,
  renderActions,
  onOpen,
}: {
  title: string;
  entries: Entry[];
  collapsed: boolean;
  onToggle: () => void;
  actions: ReactNode;
  renderActions: (e: Entry) => ReactNode;
  onOpen: (e: Entry) => void;
}) {
  if (entries.length === 0) return null;
  return (
    <div className="mb-1">
      <div className="group flex h-7 items-center pr-2 hover:bg-hover/50">
        <button onClick={onToggle} className="flex h-full flex-1 items-center gap-1 px-2 text-[11px] font-semibold uppercase tracking-wide text-muted hover:text-fg">
          {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          {title}
          <span className="ml-1 rounded-full bg-elev px-1.5 text-[10px] font-medium text-muted">{entries.length}</span>
        </button>
        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100">{actions}</div>
      </div>
      {!collapsed &&
        entries.map((e) => {
          const slash = e.path.lastIndexOf("/");
          const name = slash >= 0 ? e.path.slice(slash + 1) : e.path;
          const dir = slash >= 0 ? e.path.slice(0, slash) : "";
          return (
            <div
              key={`${e.group}:${e.path}`}
              onClick={() => onOpen(e)}
              title={e.path}
              className="group flex h-6 cursor-pointer items-center gap-1.5 pl-6 pr-2 text-xs hover:bg-hover"
            >
              <FileText className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span className={cn("truncate text-fg", e.code === "D" && "line-through opacity-70")}>{name}</span>
              {dir && <span className="truncate text-[11px] text-faint">{dir}</span>}
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                <div className="hidden items-center gap-0.5 group-hover:flex">{renderActions(e)}</div>
                <span className={cn("w-3 text-center font-mono text-[11px] font-semibold", CODE_TONE[e.code] ?? "text-muted")}>{e.code}</span>
              </div>
            </div>
          );
        })}
    </div>
  );
}

export default GitPanel;
