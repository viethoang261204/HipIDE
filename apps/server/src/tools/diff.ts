/**
 * Dependency-free unified diff (Myers O(ND) on lines, 3 lines of context).
 *
 * - Common prefix/suffix are trimmed first, so small edits in huge files stay cheap.
 * - If the remaining middle section is too large (> ~5k lines) or the edit distance
 *   explodes, falls back to a single "replace the changed region" hunk.
 * - `before === null` means the file did not exist (header uses /dev/null).
 */

export interface UnifiedDiffResult {
  patch: string;
  added: number;
  removed: number;
}

export interface UnifiedDiffOptions {
  context?: number;
}

const MAX_MIDDLE_LINES = 5000;
const MAX_EDIT_DISTANCE = 2000;

type Op = { t: " " | "-" | "+"; line: string; a: number; b: number };

/** marker appended (for comparison only) to a final line lacking a trailing newline */
const NOEOL = "\u0000<noeol>";

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  else lines[lines.length - 1] += NOEOL;
  return lines;
}

/** Myers diff on the middle section a[0..n), b[0..m). Returns null when too expensive. */
function myers(a: string[], b: string[]): Array<{ t: " " | "-" | "+"; ai: number; bi: number }> | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    // snapshot of v for k in [-d, d] (before this round)
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return null;

  // backtrack
  const out: Array<{ t: " " | "-" | "+"; ai: number; bi: number }> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const snap = trace[d]; // v state before round d; index k -> k + d + 1
    const get = (k: number) => snap[k + d + 1];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && get(k - 1) < get(k + 1))) prevK = k + 1;
    else prevK = k - 1;
    const prevX = get(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      out.push({ t: " ", ai: x, bi: y });
    }
    if (x === prevX) {
      // insertion (moved down)
      y--;
      out.push({ t: "+", ai: x, bi: y });
    } else {
      x--;
      out.push({ t: "-", ai: x, bi: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    out.push({ t: " ", ai: x, bi: y });
  }
  out.reverse();
  return out;
}

function emitLine(body: string[], prefix: string, l: string): void {
  let noEol = false;
  if (l.endsWith(NOEOL)) {
    noEol = true;
    l = l.slice(0, -NOEOL.length);
  }
  if (l.endsWith("\r")) l = l.slice(0, -1);
  body.push(prefix + l);
  if (noEol) body.push("\\ No newline at end of file");
}

function range(start: number, count: number): string {
  // start is 0-based index of first line in hunk
  if (count === 0) return `${start},0`;
  if (count === 1) return `${start + 1}`;
  return `${start + 1},${count}`;
}

export function unifiedDiff(path: string, before: string | null, after: string | null, opts: UnifiedDiffOptions = {}): UnifiedDiffResult {
  const context = opts.context ?? 3;
  const a = splitLines(before ?? "");
  const b = splitLines(after ?? "");

  // trim common prefix / suffix
  let pre = 0;
  const minLen = Math.min(a.length, b.length);
  while (pre < minLen && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);

  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ t: " ", line: a[i], a: i, b: i });

  let mid: Array<{ t: " " | "-" | "+"; ai: number; bi: number }> | null = null;
  if (aMid.length + bMid.length <= MAX_MIDDLE_LINES * 2 && Math.max(aMid.length, bMid.length) <= MAX_MIDDLE_LINES) {
    mid = myers(aMid, bMid);
  }
  if (!mid) {
    mid = [];
    for (let i = 0; i < aMid.length; i++) mid.push({ t: "-", ai: i, bi: 0 });
    for (let j = 0; j < bMid.length; j++) mid.push({ t: "+", ai: aMid.length, bi: j });
  }
  for (const o of mid) {
    ops.push({ t: o.t, line: o.t === "+" ? bMid[o.bi] : aMid[o.ai], a: pre + o.ai, b: pre + o.bi });
  }
  for (let i = 0; i < suf; i++) {
    const ai = a.length - suf + i;
    const bi = b.length - suf + i;
    ops.push({ t: " ", line: a[ai], a: ai, b: bi });
  }

  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.t === "+") added++;
    else if (o.t === "-") removed++;
  }

  const p = path.replace(/\\/g, "/");
  const header = [`--- ${before === null ? "/dev/null" : "a/" + p}`, `+++ ${after === null ? "/dev/null" : "b/" + p}`];
  if (added === 0 && removed === 0) return { patch: "", added: 0, removed: 0 };

  // group changes into hunks
  const out: string[] = [...header];
  const changeIdx: number[] = [];
  ops.forEach((o, i) => {
    if (o.t !== " ") changeIdx.push(i);
  });

  let ci = 0;
  while (ci < changeIdx.length) {
    const start = Math.max(0, changeIdx[ci] - context);
    let end = Math.min(ops.length - 1, changeIdx[ci] + context);
    ci++;
    while (ci < changeIdx.length && changeIdx[ci] - context <= end + 1) {
      end = Math.min(ops.length - 1, changeIdx[ci] + context);
      ci++;
    }
    let aStart = -1;
    let bStart = -1;
    let aCount = 0;
    let bCount = 0;
    const body: string[] = [];
    for (let i = start; i <= end; i++) {
      const o = ops[i];
      if (o.t !== "+") {
        if (aStart < 0) aStart = o.a;
        aCount++;
      }
      if (o.t !== "-") {
        if (bStart < 0) bStart = o.b;
        bCount++;
      }
      emitLine(body, o.t, o.line);
    }
    // starting line numbers for empty sides
    if (aStart < 0) aStart = ops[start].a; // pure insertion: a index of insertion point
    if (bStart < 0) bStart = ops[start].b;
    const aHdr = aCount === 0 ? `${aStart},0` : range(aStart, aCount);
    const bHdr = bCount === 0 ? `${bStart},0` : range(bStart, bCount);
    out.push(`@@ -${aHdr} +${bHdr} @@`);
    out.push(...body);
  }
  return { patch: out.join("\n") + "\n", added, removed };
}
