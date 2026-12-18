/**
 * Pure string-replacement logic for edit_file (kept separate so it is easy to test).
 */

export interface EditOp {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export type ApplyEditsResult =
  | { ok: true; content: string; replacements: number }
  | { ok: false; error: string };

function countOccurrences(hay: string, needle: string): number[] {
  const idx: number[] = [];
  if (!needle) return idx;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) break;
    idx.push(i);
    from = i + needle.length;
  }
  return idx;
}

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Build a helpful hint when old_string isn't found. */
export function nearestHint(content: string, oldString: string): string {
  const lines = content.split("\n");
  const oldLines = oldString.split("\n").map((l) => l.replace(/\r$/, ""));

  // 1) whitespace-insensitive match of the whole block
  const sqOld = squash(oldString);
  if (sqOld) {
    for (let i = 0; i < lines.length; i++) {
      // try windows of the same number of lines
      const win = lines.slice(i, i + oldLines.length).join("\n");
      if (squash(win) === sqOld) {
        return `A block matching old_string except for whitespace/indentation exists at line ${i + 1}:\n${numbered(lines, i, i + oldLines.length)}\nCopy the exact text (including indentation) from read_file output.`;
      }
    }
  }

  // 2) best matching anchor line
  const anchors = oldLines.map((l) => l.trim()).filter((l) => l.length >= 3);
  const scored: Array<{ line: number; score: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    let best = 0;
    for (const a of anchors) {
      if (t === a) best = Math.max(best, 1);
      else if (t.includes(a) || a.includes(t)) best = Math.max(best, Math.min(t.length, a.length) / Math.max(t.length, a.length));
      else best = Math.max(best, similarity(t, a));
    }
    if (best >= 0.6) scored.push({ line: i, score: best });
  }
  scored.sort((x, y) => y.score - x.score || x.line - y.line);
  const picks: number[] = [];
  for (const s of scored) {
    if (picks.every((p) => Math.abs(p - s.line) > 3)) picks.push(s.line);
    if (picks.length >= 3) break;
  }
  if (!picks.length) return "No similar lines found. Re-read the file with read_file and copy the exact text.";
  return (
    "Closest matching location(s) in the current file:\n" +
    picks.map((p) => numbered(lines, Math.max(0, p - 2), Math.min(lines.length, p + 3))).join("\n---\n") +
    "\nRe-read the file with read_file and copy the exact text (old_string must match exactly, including whitespace)."
  );
}

function numbered(lines: string[], from: number, to: number): string {
  const out: string[] = [];
  for (let i = from; i < to && i < lines.length; i++) out.push(`${String(i + 1).padStart(6)}\t${lines[i].replace(/\r$/, "")}`);
  return out.join("\n");
}

/** cheap bigram Dice similarity, 0..1 */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  if (Math.abs(a.length - b.length) > Math.max(a.length, b.length) * 0.6) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const c = grams.get(g) ?? 0;
    if (c > 0) {
      grams.set(g, c - 1);
      inter++;
    }
  }
  return (2 * inter) / (a.length - 1 + (b.length - 1));
}

/**
 * Apply edits in order (each sees the result of the previous one). All-or-nothing.
 * Line endings: if the file uses CRLF and an edit uses LF only, the edit is matched/applied in LF form
 * and the file is converted back to CRLF afterwards.
 */
export function applyEdits(original: string, edits: EditOp[]): ApplyEditsResult {
  if (!Array.isArray(edits) || edits.length === 0) return { ok: false, error: "edits must be a non-empty array" };
  const crlf = /\r\n/.test(original) && !/(^|[^\r])\n/.test(original);
  let content = crlf ? original.replace(/\r\n/g, "\n") : original;
  let total = 0;
  for (let n = 0; n < edits.length; n++) {
    const e = edits[n];
    const label = edits.length > 1 ? `Edit #${n + 1}: ` : "";
    if (!e || typeof e.old_string !== "string" || typeof e.new_string !== "string") {
      return { ok: false, error: `${label}each edit needs string fields old_string and new_string` };
    }
    let oldS = e.old_string;
    let newS = e.new_string;
    if (crlf) {
      oldS = oldS.replace(/\r\n/g, "\n");
      newS = newS.replace(/\r\n/g, "\n");
    }
    if (oldS === "") return { ok: false, error: `${label}old_string is empty. To create or overwrite a whole file use write_file.` };
    if (oldS === newS) return { ok: false, error: `${label}old_string and new_string are identical – nothing to change.` };
    const hits = countOccurrences(content, oldS);
    if (hits.length === 0) {
      const prev = n > 0 ? ` (note: edits #1..#${n} were already applied in memory before this one)` : "";
      return { ok: false, error: `${label}old_string not found in file${prev}.\n${nearestHint(content, oldS)}` };
    }
    if (hits.length > 1 && !e.replace_all) {
      const at = hits.slice(0, 10).map((i) => lineOf(content, i));
      return {
        ok: false,
        error: `${label}old_string is not unique – found ${hits.length} matches (lines ${at.join(", ")}${hits.length > 10 ? ", …" : ""}). Include more surrounding context to make it unique, or set replace_all: true to change every occurrence.`,
      };
    }
    if (e.replace_all) {
      content = content.split(oldS).join(newS);
      total += hits.length;
    } else {
      const i = hits[0];
      content = content.slice(0, i) + newS + content.slice(i + oldS.length);
      total += 1;
    }
  }
  if (crlf) content = content.replace(/\n/g, "\r\n");
  return { ok: true, content, replacements: total };
}
