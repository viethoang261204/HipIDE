/**
 * .gitignore handling (root + nested .gitignore files + .git/info/exclude) using the `ignore` package.
 */
import fs from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";

/** Directories never shown / searched. */
export const ALWAYS_HIDDEN = new Set([".git"]);
/** Directories shown in the tree but never descended into automatically and never searched. */
export const HEAVY_DIRS = new Set(["node_modules"]);

export class IgnoreRules {
  private cache = new Map<string, Ignore | null>();
  constructor(private root: string) {}

  invalidate(): void {
    this.cache.clear();
  }

  private load(dirRel: string): Ignore | null {
    if (this.cache.has(dirRel)) return this.cache.get(dirRel)!;
    let ig: Ignore | null = null;
    const files = [path.join(this.root, dirRel, ".gitignore")];
    if (dirRel === "") files.push(path.join(this.root, ".git", "info", "exclude"));
    for (const f of files) {
      try {
        const txt = fs.readFileSync(f, "utf8");
        if (!ig) ig = ignore({ allowRelativePaths: true });
        ig.add(txt);
      } catch {
        /* missing */
      }
    }
    this.cache.set(dirRel, ig);
    return ig;
  }

  /**
   * Is a path (posix, relative to root) ignored? Directories should pass isDir=true so that
   * "build/"-style patterns match. Parent directories are assumed to have been checked by callers
   * that walk top-down; for standalone checks use isIgnoredDeep.
   */
  isIgnored(rel: string, isDir: boolean): boolean {
    if (!rel) return false;
    const segs = rel.split("/");
    if (segs.some((s) => ALWAYS_HIDDEN.has(s))) return true;
    const name = segs[segs.length - 1];
    if (isDir && HEAVY_DIRS.has(name)) return false; // shown, just not expanded
    return this.matches(rel, isDir);
  }

  /** Do the .gitignore files match it? */
  matches(rel: string, isDir: boolean): boolean {
    const segs = rel.split("/");
    // check each ancestor directory's .gitignore, deepest last
    for (let i = 0; i < segs.length; i++) {
      const dirRel = segs.slice(0, i).join("/");
      const ig = this.load(dirRel);
      if (!ig) continue;
      const sub = segs.slice(i).join("/") + (isDir ? "/" : "");
      try {
        if (ig.ignores(sub)) return true;
      } catch {
        /* invalid path for ignore – treat as not ignored */
      }
    }
    return false;
  }

  /** Check a path and all its ancestors. */
  isIgnoredDeep(rel: string, isDir: boolean): boolean {
    if (!rel) return false;
    const segs = rel.split("/");
    for (let i = 1; i < segs.length; i++) {
      if (this.isIgnored(segs.slice(0, i).join("/"), true)) return true;
    }
    return this.isIgnored(rel, isDir);
  }
}
