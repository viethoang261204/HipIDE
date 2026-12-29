/** Extensions that live inside the code editor: Error Lens, Git Blame, Emmet, snippets. */
import { emmetCSS, emmetHTML, emmetJSX } from "emmet-monaco-es";
import type { GitBlame, ID } from "@hipide/shared";
import { onEvent, rpc } from "@/lib/rpc";
import { dataStore } from "@/stores/data";
import { monaco } from "@/features/editor/monaco";
import { useEditor } from "@/features/editor/store";
import { extEnabled, useExt } from "./store";
import { formatNow } from "./format";

const endOfLine = (model: monaco.editor.ITextModel, line: number) => new monaco.Range(line, model.getLineMaxColumn(line), line, model.getLineMaxColumn(line));

function ago(t: number): string {
  const days = Math.floor((Date.now() - t) / 86_400_000);
  if (days < 1) return "trong 24 giờ qua";
  if (days < 30) return `${days} ngày trước`;
  if (days < 365) return `${Math.floor(days / 30)} tháng trước`;
  return `${Math.floor(days / 365)} năm trước`;
}

/** Wires the per-editor extensions. `pathOf` gives the file shown right now. */
export function attachEditorExtensions(ed: monaco.editor.IStandaloneCodeEditor, projectId: ID, pathOf: () => string | null): () => void {
  const subs: Array<() => void> = [];
  const own = (d: monaco.IDisposable) => subs.push(() => d.dispose());
  const after = (content: string, inlineClassName: string) => ({ content, inlineClassName, cursorStops: monaco.editor.InjectedTextCursorStops.None });

  own(
    ed.addAction({
      id: "hipide.prettier",
      label: "Format with Prettier",
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
      contextMenuGroupId: "1_modification",
      run: () => {
        const p = pathOf();
        if (p) void formatNow(projectId, p);
      },
    }),
  );

  // ── Error Lens ──
  const lens = ed.createDecorationsCollection();
  const drawErrors = () => {
    const model = ed.getModel();
    if (!model || !extEnabled("error-lens")) return lens.clear();
    const worst = new Map<number, monaco.editor.IMarker>();
    for (const m of monaco.editor.getModelMarkers({ resource: model.uri })) {
      if (m.severity < monaco.MarkerSeverity.Warning || m.startLineNumber > model.getLineCount()) continue;
      const cur = worst.get(m.startLineNumber);
      if (!cur || m.severity > cur.severity) worst.set(m.startLineNumber, m);
    }
    lens.set(
      [...worst].map(([line, m]) => {
        const kind = m.severity === monaco.MarkerSeverity.Error ? "err" : "warn";
        const text = m.message.split("\n")[0]!;
        return {
          range: endOfLine(model, line),
          options: {
            isWholeLine: true,
            className: `hip-lens-${kind}`,
            showIfCollapsed: true,
            after: after(`    ${text.length > 160 ? text.slice(0, 159) + "…" : text}`, `hip-lens-text-${kind}`),
          },
        };
      }),
    );
  };
  own(
    monaco.editor.onDidChangeMarkers((uris) => {
      const uri = ed.getModel()?.uri.toString();
      if (uris.some((u) => u.toString() === uri)) drawErrors();
    }),
  );

  // ── Git Blame ──
  const blameLine = ed.createDecorationsCollection();
  let blame: { path: string; data: GitBlame | null } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  const drawBlame = async () => {
    const path = pathOf();
    const mine = ++seq;
    if (!path || !extEnabled("git-blame")) return blameLine.clear();
    if (blame?.path !== path) {
      const data = await rpc("git.blame", { projectId, path }).catch(() => null);
      if (mine !== seq) return;
      blame = { path, data };
    }
    const model = ed.getModel();
    const line = ed.getPosition()?.lineNumber;
    // blame knows the file on disk: with unsaved edits its line numbers are off
    if (!model || !line || !blame.data || useEditor.getState().buffers[path]?.dirty) return blameLine.clear();
    const hash = blame.data.lines[line - 1];
    if (hash === undefined) return blameLine.clear();
    const c = hash ? blame.data.commits[hash] : null;
    blameLine.set([
      { range: endOfLine(model, line), options: { showIfCollapsed: true, after: after(`      ${c ? `${c.author}, ${ago(c.time)} · ${c.summary}` : "Chưa commit"}`, "hip-blame") } },
    ]);
  };
  const soon = (fresh = false) => {
    if (fresh) blame = null;
    clearTimeout(timer);
    timer = setTimeout(() => void drawBlame(), 250);
  };
  let lastLine = 0;
  own(
    ed.onDidChangeCursorPosition((e) => {
      if (e.position.lineNumber === lastLine) return;
      lastLine = e.position.lineNumber;
      blameLine.clear();
      soon();
    }),
  );
  own(
    ed.onDidChangeModelContent(() => {
      blameLine.clear();
      soon();
    }),
  );
  own(
    ed.onDidChangeModel(() => {
      lastLine = 0;
      blameLine.clear();
      drawErrors();
      soon(true);
    }),
  );
  subs.push(
    onEvent("fs.changed", (d) => {
      if (d.projectId === projectId && d.paths.includes(pathOf() ?? "")) soon(true);
    }),
    onEvent("git.changed", (d) => {
      if (d.projectId === projectId) soon(true);
    }),
    dataStore.subscribe((s, prev) => {
      if (s.settings?.extensions === prev.settings?.extensions) return;
      drawErrors();
      soon();
    }),
    () => clearTimeout(timer),
  );

  return () => {
    seq++;
    for (const off of subs) off();
  };
}

// ───────────── for all editors ─────────────

/** VS Code language id → the one Monaco uses here */
const LANG: Record<string, string> = { javascriptreact: "javascript", typescriptreact: "typescript", jsonc: "json", vue: "html", svelte: "html", astro: "html" };

let started = false;
export function startEditorExtensions() {
  if (started) return;
  started = true;

  let emmet: Array<() => void> = [];
  const syncEmmet = () => {
    const on = extEnabled("emmet");
    if (on === emmet.length > 0) return;
    for (const off of emmet) off();
    emmet = on ? [emmetHTML(monaco, ["html", "php", "handlebars", "razor", "twig"]), emmetCSS(monaco, ["css", "scss", "less"]), emmetJSX(monaco, ["javascript", "typescript"])] : [];
  };

  let snippets: monaco.IDisposable[] = [];
  let seq = 0;
  const syncSnippets = async () => {
    const mine = ++seq;
    const files = useExt.getState().installed.some((e) => e.snippets) ? await rpc("ext.snippets", {}).catch(() => []) : [];
    if (mine !== seq) return;
    const by = new Map<string, (typeof files)[number]["items"]>();
    for (const f of files) {
      for (const item of f.items) {
        const ids = f.language ? [f.language] : (item.scope ?? "").split(",");
        for (const id of new Set(ids.map((x) => LANG[x.trim()] ?? x.trim()))) if (id) by.set(id, [...(by.get(id) ?? []), item]);
      }
    }
    for (const d of snippets) d.dispose();
    snippets = [...by].map(([language, items]) =>
      monaco.languages.registerCompletionItemProvider(language, {
        provideCompletionItems(model, pos) {
          const w = model.getWordUntilPosition(pos);
          const range = new monaco.Range(pos.lineNumber, w.startColumn, pos.lineNumber, w.endColumn);
          return {
            suggestions: items.flatMap((i) =>
              i.prefixes.map((p) => ({
                label: { label: p, description: i.name },
                kind: monaco.languages.CompletionItemKind.Snippet,
                insertText: i.body,
                insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                documentation: i.description || i.body,
                range,
              })),
            ),
          };
        },
      }),
    );
  };

  syncEmmet();
  void syncSnippets();
  dataStore.subscribe((s, prev) => {
    if (s.settings?.extensions !== prev.settings?.extensions) syncEmmet();
  });
  useExt.subscribe((s, prev) => {
    if (s.installed !== prev.installed) void syncSnippets();
  });
}
