import { useCallback, useEffect, useRef, useState } from "react";
import { Columns2, ExternalLink, Rows2, Undo2, ChevronUp, ChevronDown } from "lucide-react";
import type { ID } from "@hipide/shared";
import { rpc, useEvent } from "@/lib/rpc";
import { Button, Spinner, toast } from "@/components/ui";
import { monaco, setupMonaco, currentTheme, headUri, languageForPath } from "./monaco";
import { getModel, loadBuffer, errMsg } from "./buffers";
import { EDITOR_OPTIONS } from "./CodeView";
import { useEditor } from "./store";
import { ConfirmDialog } from "./ConfirmDialog";

/** Side-by-side (or inline) diff of HEAD vs the working copy buffer. */
export function DiffView({ projectId, path, onSave }: { projectId: ID; path: string; onSave: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const diffRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const originalRef = useRef<monaco.editor.ITextModel | null>(null);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const [head, setHead] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [inline, setInline] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [stats, setStats] = useState<{ added: number; removed: number; changes: number }>({ added: 0, removed: 0, changes: 0 });
  const buf = useEditor((s) => s.buffers[path]);
  const ready = buf?.status === "ready";
  /** deleted in the working tree → diff against an empty file */
  const missing = buf?.status === "error";
  const canRender = (ready || missing) && head !== undefined;

  const fetchHead = useCallback(async () => {
    try {
      const r = await rpc("git.fileAtHead", { projectId, path });
      setHead(r.content);
      setError(null);
    } catch (e) {
      setHead(null);
      setError(errMsg(e));
    }
  }, [projectId, path]);

  useEffect(() => {
    setHead(undefined);
    void fetchHead();
    void loadBuffer(projectId, path);
  }, [fetchHead, projectId, path]);

  useEvent("git.changed", (d) => d.projectId === projectId && void fetchHead());

  // create diff editor
  useEffect(() => {
    setupMonaco();
    if (!host.current || !canRender) return;
    const lang = languageForPath(path);
    const temp = getModel(path) ? null : monaco.editor.createModel("", lang);
    const modified = getModel(path) ?? temp!;
    const uri = headUri(projectId, path);
    monaco.editor.getModel(uri)?.dispose();
    const original = monaco.editor.createModel(head ?? "", lang, uri);
    originalRef.current = original;
    const de = monaco.editor.createDiffEditor(host.current, {
      ...(EDITOR_OPTIONS as monaco.editor.IStandaloneDiffEditorConstructionOptions),
      theme: currentTheme(),
      renderSideBySide: !inline,
      useInlineViewWhenSpaceIsLimited: true,
      originalEditable: false,
      readOnly: !!temp,
      renderOverviewRuler: true,
      ignoreTrimWhitespace: false,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 },
      minimap: { enabled: false },
      stickyScroll: { enabled: false },
    });
    de.setModel({ original, modified });
    diffRef.current = de;
    de.getModifiedEditor().addAction({ id: "hipide.save", label: "Save", keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS], run: () => saveRef.current() });
    const upd = () => {
      const changes = de.getLineChanges() ?? [];
      let added = 0;
      let removed = 0;
      for (const c of changes) {
        if (c.modifiedEndLineNumber >= c.modifiedStartLineNumber && c.modifiedEndLineNumber > 0) added += c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1;
        if (c.originalEndLineNumber >= c.originalStartLineNumber && c.originalEndLineNumber > 0) removed += c.originalEndLineNumber - c.originalStartLineNumber + 1;
      }
      setStats({ added, removed, changes: changes.length });
    };
    const d = de.onDidUpdateDiff(upd);
    return () => {
      d.dispose();
      de.setModel(null);
      de.dispose();
      original.dispose();
      temp?.dispose();
      originalRef.current = null;
      diffRef.current = null;
    };
    // `head` changes are applied in-place below; recreate only when identity changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRender, ready, projectId, path]);

  // update HEAD content in place
  useEffect(() => {
    const m = originalRef.current;
    if (m && head !== undefined && m.getValue() !== (head ?? "")) m.setValue(head ?? "");
  }, [head]);

  useEffect(() => {
    diffRef.current?.updateOptions({ renderSideBySide: !inline });
  }, [inline]);

  const nav = (dir: 1 | -1) => {
    const de = diffRef.current;
    if (!de) return;
    const changes = de.getLineChanges() ?? [];
    if (!changes.length) return;
    const ed = de.getModifiedEditor();
    const cur = ed.getPosition()?.lineNumber ?? 0;
    const starts = changes.map((c) => Math.max(1, c.modifiedStartLineNumber));
    const target = dir === 1 ? starts.find((l) => l > cur) ?? starts[0] : [...starts].reverse().find((l) => l < cur) ?? starts[starts.length - 1];
    ed.setPosition({ lineNumber: target, column: 1 });
    ed.revealLineInCenter(target);
    ed.focus();
  };

  const revert = async () => {
    setReverting(true);
    try {
      await rpc("git.discard", { projectId, paths: [path] });
      toast.success(`Reverted ${path}`);
      await loadBuffer(projectId, path, true);
      void fetchHead();
    } catch (e) {
      toast.error("Revert failed", { description: errMsg(e) });
    } finally {
      setReverting(false);
      setConfirmRevert(false);
    }
  };

  const isNew = head === null && !error;
  const isDeleted = missing && head != null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line bg-panel px-3 text-xs">
        <span className="text-muted">HEAD</span>
        <span className="text-faint">↔</span>
        <span className="text-fg">Working tree</span>
        {isNew && <span className="rounded bg-ok/15 px-1.5 py-0.5 text-[10px] font-medium text-ok">new file</span>}
        {isDeleted && <span className="rounded bg-err/15 px-1.5 py-0.5 text-[10px] font-medium text-err">deleted</span>}
        {error && <span className="truncate text-err" title={error}>{error}</span>}
        <span className="ml-2 font-mono text-ok">+{stats.added}</span>
        <span className="font-mono text-err">−{stats.removed}</span>
        <div className="ml-auto flex items-center gap-1">
          <Button size="icon" variant="ghost" title="Previous change" onClick={() => nav(-1)}>
            <ChevronUp size={14} />
          </Button>
          <Button size="icon" variant="ghost" title="Next change" onClick={() => nav(1)}>
            <ChevronDown size={14} />
          </Button>
          <Button size="icon" variant="ghost" title={inline ? "Side by side" : "Inline"} onClick={() => setInline((v) => !v)}>
            {inline ? <Columns2 size={14} /> : <Rows2 size={14} />}
          </Button>
          <Button size="sm" variant="ghost" disabled={isDeleted} onClick={() => useEditor.getState().open(projectId, path, { kind: "file" })}>
            <ExternalLink size={13} /> Open file
          </Button>
          <Button size="sm" variant="danger" onClick={() => setConfirmRevert(true)} loading={reverting}>
            <Undo2 size={13} /> Revert file
          </Button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        {!canRender && (
          <div className="absolute inset-0 flex items-center justify-center text-muted">
            <Spinner />
          </div>
        )}
        <div ref={host} className="h-full w-full" />
      </div>
      <ConfirmDialog
        open={confirmRevert}
        title="Revert file?"
        body={
          <>
            Discard all working-tree changes to <span className="font-mono text-fg">{path}</span>
            {isNew ? " (the new file will be removed)" : ""}. This cannot be undone.
          </>
        }
        confirmLabel="Revert"
        danger
        loading={reverting}
        onConfirm={revert}
        onClose={() => setConfirmRevert(false)}
      />
    </div>
  );
}
