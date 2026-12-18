/** Event bus: in-process listeners + broadcast to every connected WebSocket client. */
import type { EventName, RpcEvents } from "@hipide/shared";
import type { EventBus, Logger } from "./context.ts";

export interface BusClient {
  id: string;
  /** send an already-serialised frame; implementation handles backpressure */
  send(frame: string): void;
}

export interface CoreEventBus extends EventBus {
  addClient(c: BusClient): () => void;
  clients(): BusClient[];
}

export function createEventBus(log: Logger): CoreEventBus {
  const listeners = new Map<string, Set<(data: any) => void>>();
  const clients = new Map<string, BusClient>();

  return {
    emit<E extends EventName>(event: E, data: RpcEvents[E]) {
      const set = listeners.get(event);
      if (set) {
        for (const fn of [...set]) {
          try {
            fn(data);
          } catch (e) {
            log.error(`bus listener for "${event}" threw`, e);
          }
        }
      }
      if (clients.size === 0) return;
      let frame: string;
      try {
        frame = JSON.stringify({ event, data });
      } catch (e) {
        log.error(`cannot serialise event "${event}"`, e);
        return;
      }
      for (const c of clients.values()) {
        try {
          c.send(frame);
        } catch (e) {
          log.warn(`send to client ${c.id} failed`, e);
        }
      }
    },
    on<E extends EventName>(event: E, fn: (data: RpcEvents[E]) => void) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn);
      return () => {
        set!.delete(fn);
      };
    },
    addClient(c) {
      clients.set(c.id, c);
      return () => {
        clients.delete(c.id);
      };
    },
    clients: () => [...clients.values()],
  };
}
