/**
 * Tell the user when a chat needs them: a system notification while the window is in the background,
 * a toast while they look at something else in HipIDE, nothing when the chat is already on screen.
 */
import type { ID, Message } from "@hipide/shared";
import { toast } from "sonner";
import { onEvent, rpc } from "@/lib/rpc";
import { openThread } from "@/lib/actions";
import { useApp } from "@/stores/app";
import { dataStore } from "@/stores/data";
import { desktop } from "@/app/desktop";

/** a group pauses for a moment between turns; only report once it stays quiet */
const SETTLE_MS = 1500;

const focused = () => document.visibilityState === "visible" && document.hasFocus();

function onScreen(threadId: ID | undefined): boolean {
  const a = useApp.getState();
  return !!threadId && a.threadId === threadId && (a.view === "chat" || (a.view === "editor" && a.chatBeside));
}

type Level = "info" | "success" | "warning" | "error";

function tell(n: { level: Level; title: string; body?: string; threadId?: ID; id?: string; sticky?: boolean }) {
  if (dataStore.get().settings?.notifications !== false && !focused()) system(n);
  if (onScreen(n.threadId)) return;
  toast[n.level](n.title, {
    id: n.id,
    description: n.body,
    duration: n.sticky ? 15_000 : undefined,
    action: n.threadId ? { label: "Mở", onClick: () => openThread(n.threadId!) } : undefined,
  });
}

function system(n: { title: string; body?: string; threadId?: ID }) {
  const silent = dataStore.get().settings?.notificationSound === false;
  const d = desktop();
  if (d?.notify) return void d.notify({ title: n.title, body: n.body, threadId: n.threadId, silent });
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const w = new Notification(n.title, { body: n.body, tag: n.threadId, silent });
  w.onclick = () => {
    window.focus();
    if (n.threadId) openThread(n.threadId);
    w.close();
  };
}

/** browsers only allow asking from a click; the desktop window needs no permission */
export async function askPermission(): Promise<boolean> {
  if (desktop()?.notify) return true;
  if (typeof Notification === "undefined") return false;
  return (Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission) === "granted";
}

const agentName = (id: ID | null | undefined) => dataStore.get().agents.find((a) => a.id === id)?.name ?? "Agent";

async function lastWords(threadId: ID): Promise<string | undefined> {
  const messages: Message[] = await rpc("threads.get", { id: threadId }).then((r) => r.messages, () => []);
  for (const m of [...messages].reverse()) {
    if (m.role !== "agent" || m.visibility !== "public") continue;
    const text = m.parts
      .map((p) => (p.type === "text" ? p.text : ""))
      .join(" ")
      .replace(/[#*`>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text.slice(0, 140);
  }
  return undefined;
}

export function startNotifications(): () => void {
  const busy = new Set<ID>();
  const failed = new Map<ID, string>();
  const stopped = new Set<ID>();
  const timers = new Map<ID, ReturnType<typeof setTimeout>>();

  const offs = [
    onEvent("notify", (n) => tell({ level: n.level, title: n.title, body: n.body, threadId: n.threadId })),

    onEvent("approval.requested", (a) => {
      const thread = dataStore.get().threads[a.threadId];
      tell({
        level: "warning",
        title: `${agentName(a.agentId)} cần bạn duyệt`,
        body: `${a.summary || a.tool}${thread ? ` · ${thread.title}` : ""}`,
        threadId: a.threadId,
        id: `approval:${a.id}`,
        sticky: true,
      });
    }),
    onEvent("approval.resolved", ({ id }) => void toast.dismiss(`approval:${id}`)),

    onEvent("run.updated", (r) => {
      if (r.status === "error") failed.set(r.threadId, `${agentName(r.agentId)}: ${r.error ?? "lỗi"}`);
      if (r.status === "cancelled") stopped.add(r.threadId);
    }),
    onEvent("thread.updated", (t) => {
      if (t.status !== "idle") {
        clearTimeout(timers.get(t.id));
        timers.delete(t.id);
        if (!busy.has(t.id)) {
          busy.add(t.id);
          failed.delete(t.id);
          stopped.delete(t.id);
        }
        return;
      }
      if (!busy.has(t.id) || timers.has(t.id)) return;
      timers.set(
        t.id,
        setTimeout(() => {
          timers.delete(t.id);
          busy.delete(t.id);
          const error = failed.get(t.id);
          if (error) tell({ level: "error", title: `${t.title}: có lỗi`, body: error.slice(0, 200), threadId: t.id });
          else if (!stopped.has(t.id)) void lastWords(t.id).then((body) => tell({ level: "success", title: `${t.title}: đã xong`, body, threadId: t.id }));
        }, SETTLE_MS),
      );
    }),
    desktop()?.onOpenThread?.((id) => openThread(id)),
  ];
  return () => {
    offs.forEach((f) => f?.());
    timers.forEach((t) => clearTimeout(t));
  };
}
