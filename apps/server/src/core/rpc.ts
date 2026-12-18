/** In-process RPC router. Transport (WebSocket) lives in ws.ts. */
import type { RpcMethod, RpcParams, RpcResult } from "@hipide/shared";
import { RpcError, type RpcClientInfo, type RpcHandler, type RpcRouter } from "./context.ts";

export interface CoreRpcRouter extends RpcRouter {
  has(method: string): boolean;
  dispatch(method: string, params: unknown, client: RpcClientInfo): Promise<unknown>;
  methods(): string[];
}

export function createRpcRouter(onDuplicate?: (method: string) => void): CoreRpcRouter {
  const handlers = new Map<string, RpcHandler<any>>();

  async function dispatch(method: string, params: unknown, client: RpcClientInfo): Promise<unknown> {
    const h = handlers.get(method);
    if (!h) throw new RpcError("method_not_found", `Unknown method: ${method}`);
    return await h((params ?? {}) as never, client);
  }

  return {
    register<M extends RpcMethod>(method: M, handler: RpcHandler<M>) {
      if (handlers.has(method)) onDuplicate?.(method);
      handlers.set(method, handler as RpcHandler<any>);
    },
    call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
      return dispatch(method, params, { clientId: "internal" }) as Promise<RpcResult<M>>;
    },
    has: (m) => handlers.has(m),
    dispatch,
    methods: () => [...handlers.keys()].sort(),
  };
}
