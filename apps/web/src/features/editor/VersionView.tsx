import { useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { ID } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { Button, Empty, Spinner, cn, toast } from "@/components/ui";
import { monaco, setupMonaco, currentTheme, languageForPath } from "./monaco";
import { errMsg, getModel, loadBuffer, replaceText } from "./buffers";
import { EDITOR_OPTIONS } from "./CodeView";
import { useEditor } from "./store";

/** An older version of a file, picked in the Timeline: what it changed, or how it differs from the file now. */
export function VersionView({ projectId, path, id, label }: { projectId: ID; path: string; id: string; label: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<{ before: string | null; after: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(false);

  useEffect(() => {
    let gone = false;
    setData(null);
    setError(null);
    rpc("timeline.read", { projectId, path, id }).then(
      (d) => !gone && setData(d),
      (e) => !gone && setError(errMsg(e)),
    );
    void loadBuffer(projectId, path);
    return () => {
      gone = true;
    };
  }, [projectId, path, id]);

  useEffect(() => {
    if (!data || !host.current) return;
    setupMonaco();
    const lang = languageForPath(path);
    const original = monaco.editor.createModel((now ? data.after : data.before) ?? "", lang);
    const modified = monaco.editor.createModel((now ? getModel(path)?.getValue() : data.after) ?? "", lang);
    const ed = monaco.editor.createDiffEditor(host.current, {
      ...(EDITOR_OPTIONS as monaco.editor.IStandaloneDiffEditorConstructionOptions),
      theme: currentTheme(),
      readOnly: true,
      originalEditable: false,
      useInlineViewWhenSpaceIsLimited: true,
      ignoreTrimWhitespace: false,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 },
      minimap: { enabled: false },
      stickyScroll: { enabled: false },
    });
    ed.setModel({ original, modified });
    return () => {
      ed.setModel(null);
      ed.dispose();
      original.dispose();
      modified.dispose();
    };
  }, [data, now, path]);

  const restore = async () => {
    if (!data || data.after === null) return;
    try {
      await loadBuffer(projectId, path);
      // an undoable edit in the open file; nothing on disk changes until it is saved
      if (replaceText(path, data.after)) toast.success("Đã đưa bản này vào file. Ctrl+S để lưu, Ctrl+Z để bỏ.");
      else {
        await rpc("fs.write", { projectId, path, content: data.after });
        await loadBuffer(projectId, path, true);
        toast.success("Đã tạo lại file từ bản này");
      }
      useEditor.getState().open(projectId, path, { kind: "file" });
    } catch (e) {
      toast.error("Không khôi phục được", { description: errMsg(e) });
    }
  };

  if (error) return <Empty title="Không mở được bản này">{error}</Empty>;
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-3 text-[12px]">
        <span className="min-w-0 flex-1 truncate text-muted" title={label}>
          {label}
        </span>
        <button aria-pressed={!now} onClick={() => setNow(false)} className={cn("rounded px-2 py-0.5", now ? "text-muted hover:text-fg" : "bg-hover text-fg")}>
          Thay đổi của bản này
        </button>
        <button aria-pressed={now} onClick={() => setNow(true)} className={cn("rounded px-2 py-0.5", now ? "bg-hover text-fg" : "text-muted hover:text-fg")}>
          So với hiện tại
        </button>
        <Button size="sm" variant="ghost" disabled={!data || data.after === null} onClick={() => void restore()}>
          <RotateCcw size={12} /> Khôi phục
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {!data && (
          <div className="absolute inset-0 flex items-center justify-center text-muted">
            <Spinner />
          </div>
        )}
        <div ref={host} className="h-full w-full" />
      </div>
    </div>
  );
}
