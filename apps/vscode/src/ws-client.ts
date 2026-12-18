/**
 * Tiny JSON-RPC-over-WebSocket client for the HipIDE server (`/ws`).
 * Uses the global WebSocket when the extension host has one (Node ≥ 22), otherwise
 * falls back to a minimal RFC 6455 client on top of node:http (text frames only),
 * so the extension needs no runtime dependencies.
 */
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import type { Duplex } from "node:stream";

interface MinimalSocket {
  send(text: string): void;
  close(): void;
}

type Handlers = { onMessage(text: string): void; onClose(err?: Error): void };

function openGlobal(url: string, h: Handlers): Promise<MinimalSocket> {
  const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket!;
  return new Promise((resolve, reject) => {
    const ws = new WS(url);
    let opened = false;
    ws.onopen = () => {
      opened = true;
      resolve({ send: (t) => ws.send(t), close: () => ws.close() });
    };
    ws.onmessage = (ev) => h.onMessage(typeof ev.data === "string" ? ev.data : String(ev.data));
    ws.onerror = () => {
      if (!opened) reject(new Error(`Không kết nối được WebSocket ${url}`));
    };
    ws.onclose = () => h.onClose();
  });
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function openNode(url: string, h: Handlers): Promise<MinimalSocket> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === "wss:";
    const key = crypto.randomBytes(16).toString("base64");
    const req = (secure ? https : http).request({
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" },
    });
    req.setTimeout(10_000, () => req.destroy(new Error("WebSocket handshake timeout")));
    req.on("error", reject);
    req.on("response", (res) => reject(new Error(`WebSocket upgrade bị từ chối (HTTP ${res.statusCode})`)));
    req.on("upgrade", (_res, socket: Duplex, head: Buffer) => {
      let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragments: Buffer[] = [];
      let closed = false;
      const finish = (err?: Error) => {
        if (closed) return;
        closed = true;
        socket.destroy();
        h.onClose(err);
      };
      const parse = () => {
        for (;;) {
          if (buf.length < 2) return;
          const b0 = buf[0];
          const b1 = buf[1];
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const masked = (b1 & 0x80) !== 0;
          const maskKey = masked ? buf.subarray(off, off + 4) : null;
          if (masked) off += 4;
          if (buf.length < off + len) return;
          let payload = buf.subarray(off, off + len);
          if (maskKey) payload = Buffer.from(payload.map((v, i) => v ^ maskKey[i & 3]));
          buf = buf.subarray(off + len);
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          if (opcode === 0x8) return finish();
          if (opcode === 0x9) {
            socket.write(encodeFrame(0xa, payload));
            continue;
          }
          if (opcode === 0xa) continue;
          if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
            fragments.push(Buffer.from(payload));
            if (fin) {
              const text = Buffer.concat(fragments).toString("utf8");
              fragments = [];
              h.onMessage(text);
            }
          }
        }
      };
      socket.on("data", (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        parse();
      });
      socket.on("error", (e) => finish(e));
      socket.on("close", () => finish());
      resolve({
        send: (t) => socket.write(encodeFrame(0x1, Buffer.from(t, "utf8"))),
        close: () => {
          try {
            socket.write(encodeFrame(0x8, Buffer.alloc(0)));
          } catch {
            /* ignore */
          }
          finish();
        },
      });
      parse();
    });
    req.end();
  });
}

/** Open a connection, perform one RPC call, close. */
export async function rpcCall<T = unknown>(serverUrl: string, method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
  const wsUrl = serverUrl.replace(/^http/, "ws").replace(/\/+$/, "") + "/ws";
  let settle: { resolve(v: T): void; reject(e: Error): void } | null = null;
  const result = new Promise<T>((resolve, reject) => (settle = { resolve, reject }));
  const handlers: Handlers = {
    onMessage(text) {
      let msg: { id?: unknown; result?: unknown; error?: { code: string; message: string } };
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.id !== 1) return;
      if (msg.error) settle?.reject(new Error(msg.error.message || msg.error.code));
      else settle?.resolve(msg.result as T);
    },
    onClose(err) {
      settle?.reject(err ?? new Error("Kết nối tới HipIDE server bị đóng"));
    },
  };
  const hasGlobal = typeof (globalThis as { WebSocket?: unknown }).WebSocket === "function";
  const sock = await (hasGlobal ? openGlobal(wsUrl, handlers) : openNode(wsUrl, handlers));
  const timer = setTimeout(() => settle?.reject(new Error(`RPC ${method} timeout`)), timeoutMs);
  try {
    sock.send(JSON.stringify({ id: 1, method, params }));
    return await result;
  } finally {
    clearTimeout(timer);
    settle = null;
    sock.close();
  }
}
