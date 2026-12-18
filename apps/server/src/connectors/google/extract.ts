/**
 * Dependency-free content extraction helpers: CSV → markdown tables, light PDF text
 * extraction, and Office Open XML (docx / pptx / xlsx) text extraction via a tiny zip reader.
 */
import { inflateRawSync, inflateSync } from "node:zlib";

// ───────────────────────── markdown tables ─────────────────────────

function cell(v: unknown): string {
  return String(v ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function toMarkdownTable(rows: unknown[][], opts: { maxRows: number; maxCols?: number }): string {
  const maxCols = opts.maxCols ?? 40;
  const data = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim() !== ""));
  if (data.length === 0) return "_(trống)_";
  const width = Math.min(maxCols, Math.max(...data.map((r) => r.length)));
  if (width === 0) return "_(trống)_";
  const norm = (r: unknown[]) => Array.from({ length: width }, (_, i) => cell(r[i]));
  const [head, ...body] = data;
  const shown = body.slice(0, opts.maxRows);
  const lines = [
    `| ${norm(head!).join(" | ")} |`,
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...shown.map((r) => `| ${norm(r).join(" | ")} |`),
  ];
  const notes: string[] = [];
  if (body.length > shown.length) notes.push(`… ${body.length - shown.length} dòng nữa bị lược bớt (tổng ${body.length} dòng dữ liệu)`);
  const widest = Math.max(...data.map((r) => r.length));
  if (widest > width) notes.push(`… ${widest - width} cột nữa bị lược bớt`);
  if (notes.length) lines.push("", `_${notes.join("; ")}_`);
  return lines.join("\n");
}

/** RFC-4180-ish CSV parser (handles quotes, escaped quotes, CRLF, newlines in quoted cells). */
export function parseCsv(text: string, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length >= maxRows) return rows;
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ───────────────────────── text helpers ─────────────────────────

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

function safeFromCodePoint(n: number): string {
  try {
    return String.fromCodePoint(n);
  } catch {
    return "";
  }
}

/** Very small HTML → text (used for "published to web" pages). */
export function htmlToText(html: string): string {
  const titleM = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const body = html
    .replace(/<(script|style|noscript|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|table|section|article)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<t[dh][^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, "");
  const text = decodeXmlEntities(body)
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
  return titleM ? `# ${decodeXmlEntities(titleM[1]!.trim())}\n\n${text}` : text;
}

/** Share of characters that look like real text (used to reject garbage extraction). */
export function printableRatio(s: string): number {
  if (!s.length) return 0;
  let ok = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || (c >= 0xa0 && c !== 0xfffd)) ok++;
  }
  return ok / s.length;
}

// ───────────────────────── PDF ─────────────────────────

function pdfUnescape(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const n = s[++i];
    if (n === undefined) break;
    if (n === "n") out += "\n";
    else if (n === "r") out += "\r";
    else if (n === "t") out += "\t";
    else if (n === "b") out += "\b";
    else if (n === "f") out += "\f";
    else if (n === "\r" || n === "\n") {
      if (n === "\r" && s[i + 1] === "\n") i++;
    } else if (/[0-7]/.test(n)) {
      let oct = n;
      while (oct.length < 3 && /[0-7]/.test(s[i + 1] ?? "")) oct += s[++i];
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else out += n;
  }
  return out;
}

/** Decode a PDF string literal's bytes (UTF-16BE with BOM, otherwise PDFDocEncoding≈latin1). */
function pdfBytesToText(bin: string): string {
  if (bin.charCodeAt(0) === 0xfe && bin.charCodeAt(1) === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bin.length; i += 2) out += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
    return out;
  }
  return bin;
}

function hexToBin(hex: string): string {
  const h = hex.replace(/[^0-9a-fA-F]/g, "");
  let out = "";
  for (let i = 0; i < h.length; i += 2) out += String.fromCharCode(parseInt(h.slice(i, i + 2).padEnd(2, "0"), 16));
  return out;
}

/** Pull text out of one decoded content stream (Tj, TJ, ', " operators). */
function textFromContentStream(cs: string): string {
  if (!/\bBT\b/.test(cs)) return "";
  let out = "";
  const re = /\((?:\\[\s\S]|[^\\)])*\)|<[0-9a-fA-F\s]*>|\[|\]|\b(?:Tj|TJ|Td|TD|Tm|T\*|ET|BT)\b|'|"/g;
  let m: RegExpExecArray | null;
  let pending = "";
  while ((m = re.exec(cs))) {
    const t = m[0];
    if (t.startsWith("(")) pending += pdfBytesToText(pdfUnescape(t.slice(1, -1)));
    else if (t.startsWith("<") && t.length > 2) pending += pdfBytesToText(hexToBin(t.slice(1, -1)));
    else if (t === "Tj" || t === "TJ") {
      out += pending;
      pending = "";
    } else if (t === "'" || t === '"') {
      out += "\n" + pending;
      pending = "";
    } else if (t === "Td" || t === "TD" || t === "T*" || t === "Tm") {
      if (!out.endsWith("\n") && out.length) out += "\n";
      pending = "";
    } else if (t === "ET") {
      if (!out.endsWith("\n")) out += "\n";
      pending = "";
    } else if (t === "BT") pending = "";
  }
  return out;
}

/**
 * Best-effort PDF text extraction (FlateDecode streams + simple text operators).
 * Returns null when the result looks like garbage (CID fonts / scanned images).
 */
export function extractPdfText(buf: Buffer): string | null {
  const bin = buf.toString("latin1");
  if (!bin.startsWith("%PDF")) return null;
  const parts: string[] = [];
  const re = /<<((?:(?!>>\s*stream)[\s\S]){0,4000}?)>>\s*stream\r?\n/g;
  let m: RegExpExecArray | null;
  let total = 0;
  while ((m = re.exec(bin))) {
    const dict = m[1] ?? "";
    const start = m.index + m[0].length;
    const end = bin.indexOf("endstream", start);
    if (end < 0) break;
    re.lastIndex = end + 9;
    if (/\/Subtype\s*\/Image|\/Type\s*\/XObject|\/FontFile|\/Type\s*\/Metadata/.test(dict)) continue;
    let data = Buffer.from(bin.slice(start, end), "latin1");
    if (/\/FlateDecode/.test(dict)) {
      try {
        data = inflateSync(data);
      } catch {
        try {
          data = inflateSync(data.subarray(0, Math.max(0, data.length - 2)));
        } catch {
          continue;
        }
      }
    } else if (/\/Filter/.test(dict)) continue; // other filters (DCT, LZW, ...) unsupported
    const text = textFromContentStream(data.toString("latin1"));
    if (text.trim()) {
      parts.push(text);
      total += text.length;
      if (total > 2_000_000) break;
    }
  }
  const joined = parts
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (joined.length < 20 || printableRatio(joined) < 0.85) return null;
  return joined;
}

// ───────────────────────── ZIP / Office Open XML ─────────────────────────

/** Minimal zip reader: returns entry name → decompressed bytes for entries matching `want`. */
export function readZip(buf: Buffer, want: (name: string) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!want(name)) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) out.set(name, Buffer.from(raw));
      else if (method === 8) out.set(name, inflateRawSync(raw));
    } catch {
      /* skip corrupt entry */
    }
  }
  return out;
}

const OOXML_DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OOXML_PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const OOXML_XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export function officeKind(mime: string, name: string): "docx" | "pptx" | "xlsx" | null {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (mime === OOXML_DOCX || ext === "docx") return "docx";
  if (mime === OOXML_PPTX || ext === "pptx") return "pptx";
  if (mime === OOXML_XLSX || ext === "xlsx") return "xlsx";
  return null;
}

function numericSuffix(name: string): number {
  const m = name.match(/(\d+)\.xml$/);
  return m ? parseInt(m[1]!, 10) : 0;
}

function docxText(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/w:tc>/g, " | ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function drawingMlText(xml: string): string {
  const paras = xml.split(/<\/a:p>/);
  const lines: string[] = [];
  for (const p of paras) {
    const runs = [...p.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXmlEntities(m[1]!));
    if (runs.length) lines.push(runs.join(""));
  }
  return lines.join("\n");
}

function colIndex(ref: string): number {
  const letters = ref.replace(/[^A-Z]/gi, "").toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, n - 1);
}

function xlsxSheets(files: Map<string, Buffer>, maxSheets: number, maxRows: number): string {
  const shared: string[] = [];
  const ss = files.get("xl/sharedStrings.xml")?.toString("utf8");
  if (ss) {
    for (const si of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push([...si[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]!)).join(""));
    }
  }
  const wb = files.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const sheetNames = [...wb.matchAll(/<sheet\b[^>]*name="([^"]*)"/g)].map((m) => decodeXmlEntities(m[1]!));
  const sheetFiles = [...files.keys()]
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => numericSuffix(a) - numericSuffix(b))
    .slice(0, maxSheets);
  const out: string[] = [];
  sheetFiles.forEach((f, idx) => {
    const xml = files.get(f)!.toString("utf8");
    const rows: string[][] = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const cm of rm[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1] ?? "";
        const inner = cm[2] ?? "";
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
        const type = attrs.match(/\bt="(\w+)"/)?.[1];
        let val = "";
        if (type === "inlineStr") val = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]!)).join("");
        else {
          const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
          val = type === "s" ? (shared[parseInt(v, 10)] ?? "") : decodeXmlEntities(v);
        }
        const ci = ref ? colIndex(ref) : row.length;
        while (row.length < ci) row.push("");
        row[ci] = val;
      }
      rows.push(row);
      if (rows.length > maxRows + 1) break;
    }
    out.push(`## ${sheetNames[idx] ?? `Sheet ${idx + 1}`}\n\n${toMarkdownTable(rows, { maxRows })}`);
  });
  return out.join("\n\n");
}

/** Extract text from docx / pptx / xlsx bytes. Returns null on failure. */
export function extractOfficeText(buf: Buffer, kind: "docx" | "pptx" | "xlsx", opts: { maxSheets: number; maxRows: number }): string | null {
  try {
    if (kind === "docx") {
      const files = readZip(buf, (n) => n === "word/document.xml");
      const xml = files.get("word/document.xml");
      return xml ? docxText(xml.toString("utf8")) : null;
    }
    if (kind === "pptx") {
      const files = readZip(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
      const names = [...files.keys()].sort((a, b) => numericSuffix(a) - numericSuffix(b));
      if (!names.length) return null;
      return names.map((n, i) => `## Slide ${i + 1}\n\n${drawingMlText(files.get(n)!.toString("utf8"))}`).join("\n\n");
    }
    const files = readZip(buf, (n) => n === "xl/sharedStrings.xml" || n === "xl/workbook.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const text = xlsxSheets(files, opts.maxSheets, opts.maxRows);
    return text || null;
  } catch {
    return null;
  }
}
