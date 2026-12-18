/** Console (coloured) + rotating file logger. */
import fs from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import type { Logger } from "./context.ts";

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;

type Level = "debug" | "info" | "warn" | "error";
const COLORS: Record<Level, string> = { debug: "\x1b[90m", info: "\x1b[36m", warn: "\x1b[33m", error: "\x1b[31m" };
const RESET = "\x1b[0m";

function fmtArg(a: unknown, colors: boolean): string {
  if (typeof a === "string") return a;
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
  return inspect(a, { depth: 4, colors, breakLength: 160 });
}

export function createLogger(dataDir: string): Logger & { close(): void } {
  const dir = path.join(dataDir, "logs");
  const file = path.join(dir, "server.log");
  let fd: number | null = null;
  let size = 0;
  const debugEnabled = !!process.env.HIPIDE_DEBUG;
  const useColor = !!process.stdout.isTTY && !process.env.NO_COLOR;

  function open() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fd = fs.openSync(file, "a");
      size = fs.fstatSync(fd).size;
    } catch (e) {
      fd = null;
      console.error("[hipide] cannot open log file", e);
    }
  }

  function rotate() {
    try {
      if (fd !== null) fs.closeSync(fd);
      fd = null;
      for (let i = KEEP - 1; i >= 1; i--) {
        const src = `${file}.${i}`;
        if (fs.existsSync(src)) fs.renameSync(src, `${file}.${i + 1}`);
      }
      fs.renameSync(file, `${file}.1`);
    } catch {
      /* best effort */
    }
    open();
  }

  open();
  if (size > MAX_BYTES) rotate();

  function write(level: Level, msg: string, rest: unknown[]) {
    if (level === "debug" && !debugEnabled) {
      // debug still goes to file, not console
    }
    const ts = new Date().toISOString();
    const plain = [msg, ...rest.map((r) => fmtArg(r, false))].join(" ");
    if (level !== "debug" || debugEnabled) {
      const line = useColor
        ? `${COLORS[level]}${ts.slice(11, 19)} ${level.toUpperCase().padEnd(5)}${RESET} ${[msg, ...rest.map((r) => fmtArg(r, true))].join(" ")}`
        : `${ts} ${level.toUpperCase().padEnd(5)} ${plain}`;
      (level === "error" || level === "warn" ? console.error : console.log)(line);
    }
    if (fd !== null) {
      const buf = Buffer.from(`${ts} ${level.toUpperCase().padEnd(5)} ${plain}\n`, "utf8");
      try {
        fs.writeSync(fd, buf);
        size += buf.length;
        if (size > MAX_BYTES) rotate();
      } catch {
        /* ignore disk errors */
      }
    }
  }

  return {
    info: (m, ...r) => write("info", m, r),
    warn: (m, ...r) => write("warn", m, r),
    error: (m, ...r) => write("error", m, r),
    debug: (m, ...r) => write("debug", m, r),
    close() {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
        fd = null;
      }
    },
  };
}
