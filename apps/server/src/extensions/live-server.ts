/**
 * Live Server: serves a project folder on its own localhost port and reloads open pages when a file they use changes.
 * A separate port keeps the project's pages on another origin than HipIDE itself (see `untrustedPorts`).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import mime from "mime-types";
import type { ID, LiveServer } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import { untrustedPorts } from "../core/http.ts";
import { resolveInside, toPosixRel } from "../workspace/paths.ts";

const FIRST_PORT = 5500;
const TRIES = 30;
const POLL_MS = 400;
const MAX_WATCHED = 1000;
const MAX_HTML = 20 * 1024 * 1024;
const EVENTS = "/__hipide_live";

const CLIENT = `<script>(()=>{const es=new EventSource("${EVENTS}");es.onmessage=e=>{if(e.data!=="css")return location.reload();for(const l of document.querySelectorAll('link[rel~="stylesheet"]')){const u=new URL(l.href);if(u.origin!==location.origin)continue;u.searchParams.set("_live",Date.now());l.href=u.href}}})()</script>`;

interface Running {
  info: LiveServer;
  server: http.Server;
  clients: Set<http.ServerResponse>;
  /** files the pages asked for → mtime when served (-1 = did not exist) */
  seen: Map<string, number>;
  timer: NodeJS.Timeout;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const urlPath = (rel: string) => "/" + toPosixRel(rel).split("/").map(encodeURIComponent).join("/");

function portBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    const done = (busy: boolean) => {
      s.destroy();
      resolve(busy);
    };
    s.setTimeout(300, () => done(true));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

const listen = (server: http.Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

async function mtimeOf(file: string): Promise<number> {
  try {
    return (await fsp.stat(file)).mtimeMs;
  } catch {
    return -1;
  }
}

export class LiveServers {
  private running = new Map<ID, Running>();
  private starting = new Map<ID, Promise<Running>>();

  constructor(private ctx: AppContext) {
    ctx.bus.on("project.removed", ({ id }) => this.stop(id));
  }

  list(): LiveServer[] {
    return [...this.running.values()].map((r) => r.info);
  }

  async start(projectId: ID, relPath?: string): Promise<{ server: LiveServer; url: string }> {
    const root = this.ctx.workspace.rootOf(projectId);
    const rel = relPath ? path.relative(root, resolveInside(root, relPath)).split(path.sep).join("/") : "";
    let r = this.running.get(projectId);
    if (!r) {
      let p = this.starting.get(projectId);
      if (!p) {
        p = this.open(projectId, root).finally(() => this.starting.delete(projectId));
        this.starting.set(projectId, p);
      }
      r = await p;
    }
    return { server: r.info, url: r.info.url + (rel ? urlPath(rel) : "/") };
  }

  stop(projectId: ID): void {
    const r = this.running.get(projectId);
    if (!r) return;
    this.running.delete(projectId);
    clearInterval(r.timer);
    for (const c of r.clients) c.end();
    r.server.close();
    r.server.closeAllConnections();
    untrustedPorts.delete(r.info.port);
    this.ctx.bus.emit("live.updated", this.list());
  }

  private async open(projectId: ID, root: string): Promise<Running> {
    if (!fs.existsSync(root)) throw new RpcError("not_found", `Không thấy thư mục project: ${root}`);
    const clients: Running["clients"] = new Set();
    const seen: Running["seen"] = new Map();
    let port = 0;
    const server = http.createServer((req, res) => {
      this.serve(root, port, clients, seen, req, res).catch((e) => {
        this.ctx.log.warn("[live-server] request failed", e);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Live Server: lỗi khi đọc file");
      });
    });
    for (let p = FIRST_PORT; p < FIRST_PORT + TRIES && !port; p++) {
      if (await portBusy(p)) continue;
      untrustedPorts.add(p);
      try {
        await listen(server, p);
        port = p;
      } catch (e) {
        untrustedPorts.delete(p);
        if (!["EADDRINUSE", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      }
    }
    if (!port) throw new RpcError("no_port", `Các port ${FIRST_PORT}–${FIRST_PORT + TRIES - 1} đều đang bị chiếm`);

    let checking = false;
    const timer = setInterval(async () => {
      if (checking || !clients.size) return;
      checking = true;
      try {
        const changed: string[] = [];
        await Promise.all(
          [...seen].map(async ([file, before]) => {
            const now = await mtimeOf(file);
            if (now === before) return;
            seen.set(file, now);
            changed.push(file);
          }),
        );
        if (!changed.length) return;
        const what = changed.every((f) => f.toLowerCase().endsWith(".css")) ? "css" : "reload";
        for (const c of clients) c.write(`data: ${what}\n\n`);
      } finally {
        checking = false;
      }
    }, POLL_MS);
    timer.unref();

    const r: Running = { info: { projectId, port, url: `http://127.0.0.1:${port}` }, server, clients, seen, timer };
    this.running.set(projectId, r);
    this.ctx.log.info(`[live-server] ${root} → ${r.info.url}`);
    this.ctx.bus.emit("live.updated", this.list());
    return r;
  }

  private async serve(root: string, port: number, clients: Running["clients"], seen: Running["seen"], req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const text = (status: number, body: string) => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(body);
    };
    // another site may point its own host name at 127.0.0.1 (DNS rebinding)
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? "")) return text(403, "Forbidden host");
    if (req.method !== "GET" && req.method !== "HEAD") return text(405, "Live Server chỉ phục vụ file tĩnh (GET)");

    let rel: string;
    const rawPath = (req.url ?? "/").split(/[?#]/)[0]!;
    if (rawPath === EVENTS) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write("retry: 1000\n\n");
      clients.add(res);
      res.on("close", () => clients.delete(res));
      return;
    }
    try {
      rel = decodeURIComponent(rawPath);
    } catch {
      return text(400, "Bad path");
    }
    if (rel.includes("\0") || rel.includes("\\") || rel.includes(":")) return text(400, "Bad path");
    // .env, .git … hold secrets and are never part of a page
    if (rel.split("/").some((s) => s.startsWith(".") && s !== ".well-known")) return text(404, "Not found");

    let file: string;
    try {
      file = resolveInside(root, rel.replace(/^\/+/, ""));
    } catch {
      return text(404, "Not found");
    }
    const watch = (f: string, mtime: number) => {
      if (seen.size >= MAX_WATCHED) seen.delete(seen.keys().next().value!);
      seen.set(f, mtime);
    };

    let st = await fsp.stat(file).catch(() => null);
    if (st?.isDirectory()) {
      if (!rawPath.endsWith("/")) {
        res.writeHead(302, { Location: rawPath.replace(/^\/+/, "/") + "/" });
        res.end();
        return;
      }
      const index = path.join(file, "index.html");
      const ist = await fsp.stat(index).catch(() => null);
      if (!ist?.isFile()) {
        watch(index, -1);
        return this.html(req, res, await listing(file, rel));
      }
      file = index;
      st = ist;
    }
    if (!st?.isFile()) {
      watch(file, -1);
      return text(404, `Không thấy ${rel}`);
    }
    watch(file, st.mtimeMs);

    const type = mime.contentType(path.extname(file)) || "application/octet-stream";
    if (/^text\/html/.test(type) && st.size <= MAX_HTML) return this.html(req, res, await fsp.readFile(file, "utf8"));

    const head: http.OutgoingHttpHeaders = { "Content-Type": type, "Cache-Control": "no-store", "Accept-Ranges": "bytes" };
    let start = 0;
    let end = st.size - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else start = Math.max(0, st.size - Number(range[2]));
      if (start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
        res.end();
        return;
      }
      head["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
    }
    res.writeHead(head["Content-Range"] ? 206 : 200, { ...head, "Content-Length": st.size ? end - start + 1 : 0 });
    if (req.method === "HEAD" || !st.size) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(file, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  private html(req: http.IncomingMessage, res: http.ServerResponse, page: string): void {
    const at = page.toLowerCase().lastIndexOf("</body>");
    const out = at < 0 ? page + CLIENT : page.slice(0, at) + CLIENT + page.slice(at);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(out) });
    res.end(req.method === "HEAD" ? undefined : out);
  }
}

async function listing(dir: string, rel: string): Promise<string> {
  const entries = (await fsp.readdir(dir, { withFileTypes: true }))
    .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const link = (name: string, href: string) => `<li><a href="${escapeHtml(href)}">${escapeHtml(name)}</a></li>`;
  const items = entries.map((e) => (e.isDirectory() ? link(e.name + "/", encodeURIComponent(e.name) + "/") : link(e.name, encodeURIComponent(e.name))));
  if (rel !== "/") items.unshift(link("../", "../"));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(rel)}</title><style>body{font:14px/1.8 system-ui;margin:32px;color-scheme:light dark}ul{list-style:none;padding:0}</style></head><body><h3>${escapeHtml(rel)}</h3><ul>${items.join("")}</ul></body></html>`;
}
