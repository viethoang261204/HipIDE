/** Symbols of the file being edited: the Outline, the breadcrumbs and "Go to symbol" share them. */
import { useEffect } from "react";
import { create } from "zustand";
import { OutlineModel } from "monaco-editor/editor/contrib/documentSymbols/browser/outlineModel";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices";
import { ILanguageFeaturesService } from "monaco-editor/editor/common/services/languageFeatures";
import { monaco } from "./monaco";
import { getModel } from "./buffers";

type Sym = monaco.languages.DocumentSymbol;
const K = monaco.languages.SymbolKind;

interface OutlineState {
  path: string | null;
  symbols: Sym[];
  loading: boolean;
}
export const useOutline = create<OutlineState>()(() => ({ path: null, symbols: [], loading: false }));

/** the symbols around a line, outermost first */
export function symbolsAt(symbols: Sym[], line: number): Sym[] {
  const hit = symbols.findLast((s) => s.range.startLineNumber <= line && s.range.endLineNumber >= line);
  return hit ? [hit, ...symbolsAt(hit.children ?? [], line)] : [];
}

const byLine = (list: Sym[]): Sym[] =>
  [...list]
    .sort((a, b) => a.range.startLineNumber - b.range.startLineNumber || a.range.startColumn - b.range.startColumn)
    .map((s) => (s.children?.length ? { ...s, children: byLine(s.children) } : s));

// ───────────── languages Monaco has no symbols for ─────────────

type Rule = [RegExp, monaco.languages.SymbolKind];
const C_LIKE: Rule[] = [
  [/^\s*(?:[\w<>[\],\s]+\s)?(?:class|record)\s+(\w+)/, K.Class],
  [/^\s*(?:[\w\s]+\s)?(?:interface|trait|protocol)\s+(\w+)/, K.Interface],
  [/^\s*(?:[\w\s]+\s)?(?:struct|union)\s+(\w+)[^;]*$/, K.Struct],
  [/^\s*(?:[\w\s]+\s)?enum\s+(?:class\s+)?(\w+)/, K.Enum],
  [/^\s*(?:namespace|package|module)\s+([\w.:\\]+)/, K.Namespace],
  [/^\s*(?:[\w\s]+\s)?(?:function|func|fun|fn)\s+(?:\([^)]*\)\s*)?&?(\w+)/, K.Function],
  [/^\s*(?!return\b|else\b|new\b|throw\b|await\b|using\b|case\b|goto\b|delete\b)(?:[\w<>[\],:*&~?.]+\s+)+[*&]?([\w~]+(?:::[\w~]+)*)\s*\([^;]*$/, K.Method],
];
const RULES: Record<string, Rule[]> = {
  python: [
    [/^\s*class\s+(\w+)/, K.Class],
    [/^\s*(?:async\s+)?def\s+(\w+)/, K.Function],
    [/^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=/, K.Constant],
  ],
  go: [
    [/^func\s+(?:\([^)]*\)\s*)?(\w+)/, K.Function],
    [/^type\s+(\w+)\s+struct/, K.Struct],
    [/^type\s+(\w+)\s+interface/, K.Interface],
    [/^type\s+(\w+)/, K.Class],
  ],
  rust: [
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+|async\s+|unsafe\s+|extern\s+"[^"]*"\s+)*fn\s+(\w+)/, K.Function],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+(\w+)/, K.Struct],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+(\w+)/, K.Enum],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+(\w+)/, K.Interface],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)/, K.Module],
    [/^\s*(impl\b[^{]*[^{\s])/, K.Object],
  ],
  ruby: [
    [/^\s*class\s+([\w:]+)/, K.Class],
    [/^\s*module\s+([\w:]+)/, K.Module],
    [/^\s*def\s+([\w.?!=]+)/, K.Method],
  ],
  shell: [
    [/^\s*(?:function\s+)([\w-]+)/, K.Function],
    [/^\s*([\w-]+)\s*\(\)/, K.Function],
  ],
  powershell: [
    [/^\s*(?:function|filter)\s+([\w:-]+)/i, K.Function],
    [/^\s*class\s+(\w+)/i, K.Class],
  ],
  lua: [[/^\s*(?:local\s+)?function\s+([\w.:]+)/, K.Function]],
  sql: [[/^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+|unique\s+)?(?:table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?([\w."`[\]]+)/i, K.Struct]],
  yaml: [[/^\s*(?:-\s+)?([\w./@"'-][^:#]*?)\s*:(?:\s|$)/, K.Property]],
  ini: [
    [/^\s*\[([^\]]+)\]/, K.Namespace],
    [/^\s*([\w.-]+)\s*=/, K.Property],
  ],
};
for (const id of ["java", "csharp", "cpp", "c", "php", "kotlin", "swift", "dart", "scala"]) RULES[id] = C_LIKE;

interface Flat {
  name: string;
  kind: monaco.languages.SymbolKind;
  line: number;
  col: number;
  /** nesting: header level, or the indentation */
  level: number;
}

function markdownHeaders(lines: string[]): Flat[] {
  const out: Flat[] = [];
  let fence = "";
  lines.forEach((l, i) => {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(l)?.[1];
    if (f) {
      if (!fence) fence = f;
      else if (f[0] === fence[0] && f.length >= fence.length) fence = "";
      return;
    }
    const m = fence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) out.push({ name: `${m[1]} ${m[2]}`, kind: K.String, line: i + 1, col: 1, level: m[1]!.length });
  });
  return out;
}

function byRules(lines: string[], rules: Rule[], sections: boolean): Flat[] {
  const out: Flat[] = [];
  lines.forEach((l, i) => {
    if (out.length >= 3000 || l.length > 2000 || /^\s*(\/\/|\*|#(?!\[)|--)/.test(l)) return;
    for (const [re, kind] of rules) {
      const m = re.exec(l);
      if (!m?.[1]) continue;
      const indent = /^\s*/.exec(l)![0].replace(/\t/g, "    ").length;
      out.push({ name: m[1], kind, line: i + 1, col: l.indexOf(m[1]) + 1, level: sections ? (kind === K.Namespace ? 0 : 1) : indent });
      return;
    }
  });
  return out;
}

function nest(flat: Flat[], model: monaco.editor.ITextModel): Sym[] {
  const root: Sym[] = [];
  const open: Array<{ level: number; sym: Sym }> = [];
  flat.forEach((f, i) => {
    const next = flat.slice(i + 1).find((n) => n.level <= f.level);
    const end = next ? Math.max(f.line, next.line - 1) : model.getLineCount();
    const sym: Sym = {
      name: f.name,
      detail: "",
      kind: f.kind,
      tags: [],
      range: new monaco.Range(f.line, 1, end, model.getLineMaxColumn(end)),
      selectionRange: new monaco.Range(f.line, f.col, f.line, Math.min(f.col + f.name.length, model.getLineMaxColumn(f.line))),
      children: [],
    };
    while (open.length && open.at(-1)!.level >= f.level) open.pop();
    (open.at(-1)?.sym.children ?? root).push(sym);
    open.push({ level: f.level, sym });
  });
  return root;
}

let registered = false;
function registerProviders() {
  if (registered) return;
  registered = true;
  monaco.languages.registerDocumentSymbolProvider("markdown", { displayName: "Headers", provideDocumentSymbols: (m) => nest(markdownHeaders(m.getLinesContent()), m) });
  for (const [lang, rules] of Object.entries(RULES))
    monaco.languages.registerDocumentSymbolProvider(lang, { displayName: "HipIDE", provideDocumentSymbols: (m) => nest(byRules(m.getLinesContent(), rules, lang === "ini"), m) });
}

// ───────────── keeping it current ─────────────

/** Follow one file; `ready` once its text is loaded. */
export function useOutlineSync(path: string | null, ready: boolean) {
  useEffect(() => {
    registerProviders();
    const model = path && ready ? getModel(path) : undefined;
    if (!path || !model) {
      useOutline.setState({ path: null, symbols: [], loading: false });
      return;
    }
    if (useOutline.getState().path !== path) useOutline.setState({ path, symbols: [], loading: true });
    const registry = StandaloneServices.get(ILanguageFeaturesService).documentSymbolProvider;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: monaco.CancellationTokenSource | undefined;
    const load = async () => {
      cancel?.cancel();
      const mine = (cancel = new monaco.CancellationTokenSource());
      try {
        const outline = await OutlineModel.create(registry, model, mine.token);
        if (mine.token.isCancellationRequested || model.isDisposed()) return;
        const symbols = byLine(outline.getTopLevelSymbols() as Sym[]);
        useOutline.setState({ path, symbols, loading: false });
      } catch {
        if (!mine.token.isCancellationRequested) useOutline.setState({ loading: false });
      }
    };
    const soon = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), ms);
    };
    soon(0);
    const subs = [model.onDidChangeContent(() => soon(400)), registry.onDidChange(() => soon(100))];
    return () => {
      clearTimeout(timer);
      cancel?.cancel();
      for (const s of subs) s.dispose();
    };
  }, [path, ready]);
}
