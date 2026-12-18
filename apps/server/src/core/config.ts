/** Configuration loading (env + defaults). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT } from "@hipide/shared";
import type { AppConfig } from "./context.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parsePort(raw: string | undefined): number {
  if (!raw || !raw.trim()) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`HIPIDE_PORT không hợp lệ: "${raw}" (phải là số nguyên 0-65535)`);
  }
  return n;
}

function readVersion(): string {
  const candidates = [path.resolve(here, "../../package.json"), path.resolve(here, "../package.json")];
  for (const file of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; version?: string };
      if (pkg.version) return pkg.version;
    } catch {
      /* try next */
    }
  }
  return "0.0.0";
}

function findWebDist(): string | null {
  const env = process.env.HIPIDE_WEB_DIST;
  const candidates = env ? [path.resolve(expandHome(env))] : [];
  candidates.push(path.resolve(here, "../../../web/dist"), path.resolve(process.cwd(), "apps/web/dist"));
  for (const dir of candidates) {
    try {
      if (fs.statSync(path.join(dir, "index.html")).isFile()) return dir;
    } catch {
      /* next */
    }
  }
  return null;
}

export function loadConfig(): AppConfig {
  const port = parsePort(process.env.HIPIDE_PORT);
  const host = process.env.HIPIDE_HOST?.trim() || "127.0.0.1";
  const dataDir = path.resolve(expandHome(process.env.HIPIDE_DATA_DIR?.trim() || path.join(os.homedir(), ".hipide")));
  fs.mkdirSync(dataDir, { recursive: true });
  const publicUrl = (process.env.HIPIDE_PUBLIC_URL?.trim() || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  return { port, host, dataDir, webDistDir: findWebDist(), publicUrl, version: readVersion() };
}
