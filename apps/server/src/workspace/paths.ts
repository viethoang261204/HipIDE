/**
 * Path helpers for the workspace module. API paths are posix-relative to the project root.
 */
import path from "node:path";
import fs from "node:fs";
import { RpcError } from "../core/context.ts";

const isWin = process.platform === "win32";

/** Convert any relative path (backslashes, leading ./ or /) into a clean posix relative path ("" = root). */
export function toPosixRel(p: string | undefined | null): string {
  if (!p) return "";
  let s = String(p).replace(/\\/g, "/");
  s = path.posix.normalize(s);
  if (s === "." || s === "./") return "";
  s = s.replace(/^\.\/+/, "").replace(/\/+$/, "");
  return s === "." ? "" : s;
}

function samePathOrInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === "") return true;
  if (rel.startsWith("..") && (rel.length === 2 || rel[2] === path.sep || rel[2] === "/")) return false;
  if (path.isAbsolute(rel)) return false; // different drive on Windows
  return true;
}

function norm(p: string): string {
  const r = path.resolve(p);
  return isWin ? r.toLowerCase() : r;
}

/** Deepest existing ancestor (inclusive) realpath'ed + the remaining tail. */
function realpathExisting(abs: string): string {
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const realRootCache = new Map<string, string>();
function realRoot(root: string): string {
  let r = realRootCache.get(root);
  if (!r) {
    try {
      r = fs.realpathSync.native(root);
    } catch {
      r = path.resolve(root);
    }
    realRootCache.set(root, r);
  }
  return r;
}

/**
 * Resolve `relPath` inside `root`. Accepts posix/Windows relative paths and absolute paths that
 * already live inside the root. Rejects `..` escapes and symlink escapes.
 */
export function resolveInside(root: string, relPath: string | undefined | null): string {
  const absRoot = path.resolve(root);
  const raw = (relPath ?? "").trim();
  let abs: string;
  if (raw && (path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw))) {
    abs = path.resolve(raw);
  } else {
    const rel = raw.replace(/\\/g, "/");
    abs = path.resolve(absRoot, ...rel.split("/").filter(Boolean));
  }
  if (!samePathOrInside(norm(absRoot), norm(abs))) {
    throw new RpcError("path_outside_project", `Path is outside the project root: ${relPath}`);
  }
  // symlink escape check (only meaningful when something along the path exists)
  const realR = realRoot(absRoot);
  const realT = realpathExisting(abs);
  if (!samePathOrInside(norm(realR), norm(realT)) && !samePathOrInside(norm(absRoot), norm(realT))) {
    throw new RpcError("path_outside_project", `Path resolves (via symlink) outside the project root: ${relPath}`);
  }
  return abs;
}

/** absolute → posix relative to root */
export function relOf(root: string, abs: string): string {
  return toPosixRel(path.relative(root, abs).split(path.sep).join("/"));
}
