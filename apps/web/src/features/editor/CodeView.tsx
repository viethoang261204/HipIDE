import { useEffect, useRef } from "react";
import type { ID } from "@hipide/shared";
import { monaco, setupMonaco, currentTheme } from "./monaco";
import { getModel, getViewState, setViewState } from "./buffers";
import { useEditor, tabKey } from "./store";
import { visit } from "./nav";
import { attachEditorExtensions } from "@/features/extensions/editor";

/** The editor used last (for menus and toolbar actions like Format). */
export let activeCodeEditor: monaco.editor.IStandaloneCodeEditor | null = null;

export const EDITOR_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
  fontSize: 13,
  lineHeight: 20,
  fontLigatures: true,
  minimap: { enabled: true, renderCharacters: false, maxColumn: 80, scale: 1 },
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  cursorBlinking: "smooth",
  cursorSmoothCaretAnimation: "on",
  renderLineHighlight: "all",
  bracketPairColorization: { enabled: true },
  guides: { bracketPairs: "active", indentation: true },
  stickyScroll: { enabled: true },
  padding: { top: 8, bottom: 8 },
  tabSize: 2,
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
  fixedOverflowWidgets: true,
  "semanticHighlighting.enabled": true,
};

export function revealRange(ed: monaco.editor.ICodeEditor, line: number, col?: number, endCol?: number) {
  const model = ed.getModel();
  if (!model) return;
  const ln = Math.max(1, Math.min(line, model.getLineCount()));
  const maxCol = model.getLineMaxColumn(ln);
  const c = Math.max(1, Math.min(col ?? 1, maxCol));
  const ec = endCol ? Math.max(c, Math.min(endCol, maxCol)) : c;
  ed.setSelection(new monaco.Selection(ln, c, ln, ec));
  ed.revealLineInCenterIfOutsideViewport(ln, monaco.editor.ScrollType.Smooth);
  ed.focus();
}

/** `half`: the right side of a split editor, which leaves jumps and the saved scroll position to the left one */
export function CodeView({ projectId, path, onSave, half = false }: { projectId: ID; path: string; onSave: () => void; half?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const edRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const pathRef = useRef<string | null>(null);
  const reveal = useEditor((s) => s.reveal);
  const prefs = useEditor((s) => s.prefs);
  const prose = useEditor((s) => /^(markdown|plaintext)$/.test(s.buffers[path]?.language ?? ""));
  const look = { wordWrap: (prefs.wrap ?? prose) ? ("on" as const) : ("off" as const), minimap: { ...EDITOR_OPTIONS.minimap, enabled: prefs.minimap }, fontSize: prefs.fontSize, lineHeight: Math.round(prefs.fontSize * 1.54) };
  const lookRef = useRef(look);
  lookRef.current = look;

  // create once
  useEffect(() => {
    setupMonaco();
    if (!host.current) return;
    const ed = monaco.editor.create(host.current, { ...EDITOR_OPTIONS, ...lookRef.current, model: null, theme: currentTheme() });
    edRef.current = ed;
    activeCodeEditor = ed;
    // an action belongs to one editor, a command to the editor created last
    ed.addAction({ id: "hipide.save", label: "Save", keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS], run: () => saveRef.current() });
    // Let the app-level shortcuts through even when Monaco has focus.
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => useEditor.getState().setQuickOpen(true));
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF, () => useEditor.getState().focusSearch());

    const updateCursor = () => {
      const m = ed.getModel();
      const pos = ed.getPosition();
      if (!m || !pos) return;
      if (activeCodeEditor !== ed) return;
      if (pathRef.current) visit({ projectId, path: pathRef.current, line: pos.lineNumber });
      const sels = ed.getSelections() ?? [];
      const selected = sels.reduce((n, s) => n + m.getValueLengthInRange(s), 0);
      const opts = m.getOptions();
      useEditor.getState().setCursor({
        line: pos.lineNumber,
        col: pos.column,
        selected,
        eol: m.getEOL() === "\r\n" ? "CRLF" : "LF",
        tabSize: opts.tabSize,
        insertSpaces: opts.insertSpaces,
      });
    };
    const d1 = ed.onDidChangeCursorSelection(updateCursor);
    const d2 = ed.onDidChangeModel(updateCursor);
    const d4 = ed.onDidFocusEditorWidget(() => {
      activeCodeEditor = ed;
      updateCursor();
    });
    // Double-click / edit pins a preview tab
    const d3 = ed.onMouseDown((e) => {
      if (!half && e.event.detail >= 2 && pathRef.current) useEditor.getState().pin(projectId, tabKey("file", pathRef.current));
    });
    const detach = attachEditorExtensions(ed, projectId, () => pathRef.current);
    return () => {
      detach();
      if (pathRef.current && !half) setViewState(pathRef.current, ed.saveViewState());
      d1.dispose();
      d2.dispose();
      d3.dispose();
      d4.dispose();
      ed.setModel(null);
      ed.dispose();
      edRef.current = null;
      if (activeCodeEditor !== ed) return;
      activeCodeEditor = null;
      useEditor.getState().setCursor(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    edRef.current?.updateOptions(lookRef.current);
  }, [prefs, prose]);

  // swap model on path change
  useEffect(() => {
    const ed = edRef.current;
    if (!ed) return;
    if (!half && pathRef.current && pathRef.current !== path) setViewState(pathRef.current, ed.saveViewState());
    const model = getModel(path) ?? null;
    pathRef.current = path;
    if (ed.getModel() !== model) ed.setModel(model);
    const vs = half ? null : getViewState(path);
    if (vs) ed.restoreViewState(vs);
    activeCodeEditor = ed;
    ed.focus();
  }, [path]);

  // go-to-line requests
  useEffect(() => {
    const ed = edRef.current;
    if (half || !ed || !reveal || reveal.key !== tabKey("file", path)) return;
    if (!ed.getModel()) return;
    // defer so a fresh model has laid out
    const id = requestAnimationFrame(() => {
      revealRange(ed, reveal.line, reveal.col, reveal.endCol);
      useEditor.getState().clearReveal();
    });
    return () => cancelAnimationFrame(id);
  }, [reveal, path]);

  return <div ref={host} className="h-full w-full" />;
}
