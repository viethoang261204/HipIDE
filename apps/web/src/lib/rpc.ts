/**
 * Typed WebSocket RPC client. FROZEN during the parallel build.
 *   const threads = await rpc("threads.list", { projectId });
 *   const off = onEvent("message.delta", (d) => ...);
 *   useEvent("thread.updated", (t) => ...)   // React hook
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { EventName, RpcEvents, RpcMethod, RpcParams, RpcResult, RpcResponse, RpcEventFrame } from "@hipide/shared";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export class RpcCallError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export type ConnState = "connecting" | "open" | "closed";

function wsUrl(): string {
  const override = (window as any).__HIPIDE_SERVER__ as string | undefined; // set by desktop / vscode shells
  if (override) return override.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}

export function httpBase(): string {
  const override = (window as any).__HIPIDE_SERVER__ as string | undefined;
  return override ? override.replace(/\/$/, "") : "";
}

class RpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private queue: string[] = [];
  private listeners = new Map<string, Set<(d: any) => void>>();
  private stateListeners = new Set<() => void>();
  private retry = 0;
  state: ConnState = "connecting";

  constructor() {
    this.connect();
  }

  private setState(s: ConnState) {
    this.state = s;
    this.stateListeners.forEach((f) => f());
  }

  private connect() {
    this.setState("connecting");
    const ws = new WebSocket(wsUrl());
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setState("open");
      for (const m of this.queue.splice(0)) ws.send(m);
      this.emitLocal("__reconnected", {});
    };
    ws.onmessage = (ev) => {
      let msg: RpcResponse | RpcEventFrame;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if ("event" in msg) {
        this.emitLocal(msg.event, msg.data);
      } else if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new RpcCallError(msg.error.code, msg.error.message));
        else p.resolve(msg.result);
      }
    };
    ws.onclose = () => {
      this.setState("closed");
      for (const [, p] of this.pending) p.reject(new RpcCallError("disconnected", "Connection lost"));
      this.pending.clear();
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
  }

  private emitLocal(event: string, data: unknown) {
    this.listeners.get(event)?.forEach((fn) => {
      try {
        fn(data);
      } catch (e) {
        console.error(e);
      }
    });
  }

  call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const id = this.nextId++;
    const frame = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(frame);
      else this.queue.push(frame);
    });
  }

  on(event: string, fn: (d: any) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  subscribeState(fn: () => void) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }
}

export const client = new RpcClient();

export function rpc<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
  return client.call(method, params);
}

export function onEvent<E extends EventName>(event: E, fn: (data: RpcEvents[E]) => void): () => void {
  return client.on(event, fn);
}

/** fires after the socket reconnects – refetch state here */
export function onReconnect(fn: () => void): () => void {
  return client.on("__reconnected", fn);
}

export function useEvent<E extends EventName>(event: E, fn: (data: RpcEvents[E]) => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => client.on(event, (d) => ref.current(d)), [event]);
}

export function useConnState(): ConnState {
  return useSyncExternalStore(
    (f) => client.subscribeState(f),
    () => client.state,
  );
}

/** upload a file, returns Attachment */
export async function uploadAttachment(file: File) {
  const fd = new FormData();
  fd.append("file", file, file.name);
  const res = await fetch(`${httpBase()}/api/attachments`, { method: "POST", body: fd });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  return (await res.json()) as import("@hipide/shared").Attachment;
}
