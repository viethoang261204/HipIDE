/** Fastify instance + core HTTP routes (health, attachments, static web UI). */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import mime from "mime-types";
import { nanoid } from "nanoid";
import type { Attachment } from "@hipide/shared";
import type { AppConfig, AppContext, Logger } from "./context.ts";

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?$/i;
const APP_ORIGIN = /^(vscode-webview|vscode-file|file|app|tauri):\/\//i;

/** Ports serving the user's own pages (Live Server): localhost, but not allowed to drive HipIDE. */
export const untrustedPorts = new Set<number>();

export function isAllowedOrigin(origin: string | undefined, publicUrl: string): boolean {
  if (!origin || origin === "null") return true; // same-origin, curl, electron file://
  if (LOCAL_ORIGIN.test(origin) && untrustedPorts.has(Number(origin.split(":").pop()))) return false;
  if (LOCAL_ORIGIN.test(origin) || APP_ORIGIN.test(origin)) return true;
  try {
    return new URL(publicUrl).origin === origin;
  } catch {
    return false;
  }
}

export function safeFileName(name: string | undefined): string {
  let base = path.basename(String(name ?? "").replace(/\\/g, "/"));
  base = base.normalize("NFC").replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_").replace(/^\.+/, "").trim();
  if (base.length > 120) {
    const ext = path.extname(base).slice(0, 16);
    base = base.slice(0, 120 - ext.length) + ext;
  }
  return base || "file";
}

function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

const RESERVED = /^\/(api|ws|mcp)(\/|$|\?)/;

export async function createHttp(config: AppConfig, log: Logger): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024, trustProxy: false, forceCloseConnections: true });

  await app.register(cors, {
    origin: (origin, cb) => cb(null, isAllowedOrigin(origin, config.publicUrl)),
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 20 } });
  await app.register(websocket, {
    options: {
      maxPayload: 64 * 1024 * 1024,
      verifyClient: (info: { origin?: string }, cb: (ok: boolean, code?: number) => void) => cb(isAllowedOrigin(info.origin, config.publicUrl), 403),
    },
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) log.error(`http ${req.method} ${req.url} failed`, err);
    else log.debug(`http ${req.method} ${req.url} -> ${status}: ${err.message}`);
    if (!reply.sent) void reply.status(status).send({ error: { code: err.code || (status >= 500 ? "internal" : "bad_request"), message: err.message } });
  });

  if (config.webDistDir) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: "/",
      index: ["index.html"],
      setHeaders(res, filePath) {
        if (filePath.endsWith("index.html")) res.header("Cache-Control", "no-cache");
        else if (/[\\/]assets[\\/]/.test(filePath)) res.header("Cache-Control", "public, max-age=31536000, immutable");
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    const url = req.url;
    if ((req.method === "GET" || req.method === "HEAD") && !RESERVED.test(url)) {
      if (config.webDistDir) {
        void reply.header("Cache-Control", "no-cache").type("text/html").sendFile("index.html");
        return;
      }
      if (url === "/" || url.startsWith("/?")) {
        void reply
          .type("text/html; charset=utf-8")
          .send(
            `<!doctype html><meta charset="utf-8"><title>HipIDE</title><body style="font-family:system-ui;background:#0b0d10;color:#ddd;padding:40px">` +
              `<h2>HipIDE server v${config.version} đang chạy</h2><p>Chưa build giao diện web (apps/web/dist). Chạy <code>pnpm --filter @hipide/web build</code> hoặc dùng dev server của Vite.</p></body>`,
          );
        return;
      }
    }
    void reply.status(404).send({ error: { code: "not_found", message: `Route ${req.method} ${url.split("?")[0]} not found` } });
  });

  return app;
}

/** Core HTTP routes. `getCtx` is read lazily at request time (repos are attached after createCore). */
export function registerCoreRoutes(app: FastifyInstance, config: AppConfig, log: Logger, getCtx: () => Partial<AppContext>) {
  const attachDir = path.join(config.dataDir, "attachments");

  app.get("/api/health", async () => ({ ok: true, version: config.version }));

  app.post("/api/attachments", async (req, reply) => {
    const repos = getCtx().repos;
    if (!repos) return reply.status(503).send({ error: { code: "not_ready", message: "Server is still starting" } });
    if (!req.isMultipart()) return reply.status(400).send({ error: { code: "bad_request", message: 'Expected multipart/form-data with field "file"' } });
    const part = await req.file();
    if (!part) return reply.status(400).send({ error: { code: "bad_request", message: 'Missing field "file"' } });
    if (part.fieldname !== "file") {
      part.file.resume();
      return reply.status(400).send({ error: { code: "bad_request", message: `Unexpected field "${part.fieldname}", expected "file"` } });
    }
    const id = nanoid();
    const name = safeFileName(part.filename);
    const dir = path.join(attachDir, id);
    const filePath = path.join(dir, name);
    await fsp.mkdir(dir, { recursive: true });
    try {
      await pipeline(part.file, fs.createWriteStream(filePath));
    } catch (e) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
    if (part.file.truncated) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      return reply.status(413).send({ error: { code: "too_large", message: `File vượt quá giới hạn ${MAX_UPLOAD_BYTES / 1024 / 1024}MB` } });
    }
    const { size } = await fsp.stat(filePath);
    const declared = part.mimetype && part.mimetype !== "application/octet-stream" ? part.mimetype : "";
    const mimeType = declared || mime.lookup(name) || "application/octet-stream";
    try {
      const rec = repos.attachments.create({ id, name, mime: mimeType, size, path: filePath });
      const out: Attachment = { id: rec.id, name: rec.name, mime: rec.mime, size: rec.size, createdAt: rec.createdAt };
      log.debug(`attachment ${id} saved (${name}, ${size} bytes)`);
      return out;
    } catch (e) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>("/api/attachments/:id", async (req, reply) => {
    const repos = getCtx().repos;
    if (!repos) return reply.status(503).send({ error: { code: "not_ready", message: "Server is still starting" } });
    const att = repos.attachments.get(req.params.id);
    if (!att) return reply.status(404).send({ error: { code: "not_found", message: "Attachment not found" } });
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(att.path);
    } catch {
      return reply.status(404).send({ error: { code: "not_found", message: "Attachment file is missing on disk" } });
    }
    const type = att.mime || mime.lookup(att.name) || "application/octet-stream";
    const ct = mime.contentType(type) || type;
    return reply
      .header("Content-Type", ct)
      .header("Content-Length", stat.size)
      .header("Cache-Control", "private, max-age=86400")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Disposition", contentDisposition(req.query.download ? "attachment" : "inline", att.name))
      .send(fs.createReadStream(att.path));
  });
}
