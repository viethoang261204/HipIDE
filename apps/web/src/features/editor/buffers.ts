/**
 * Text buffers backing editor tabs: one Monaco model per open file (keeps undo history and
 * view state across tab switches), saved-version tracking for the dirty flag, and disk sync.
 */
import type { ID } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { monaco, setupMonaco, languageForPath, fileUri } from "./monaco";
import { useEditor, tabKey } from "./store";

type Model = monaco.editor.ITextModel;

const models = new Map<string, Model>();
const savedVersion = new Map<string, number>();
/** last content known to be on disk (to tell our own writes / no-op events apart) */
const diskContent = new Map<string, string>();
/** content on disk that conflicts with dirty edits, waiting for Reload / Keep mine */
const pendingDisk = new Map<string, string>();
const subs = new Map<string, monaco.IDisposable>();
const inflight = new Map<string, Promise<void>>();
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>();
let currentProject: ID | null = null;

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
};

export function imageMime(path: string): string | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_MIME[ext] ?? null;
}

const store = () => useEditor.getState();

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Switch buffers to a project, disposing models of the previous one. */
export function useBuffersFor(projectId: ID | null) {
  if (currentProject === projectId) return;
  disposeAll();
  currentProject = projectId;
}

export function getModel(path: string): Model | undefined {
  const m = models.get(path);
  return m && !m.isDisposed() ? m : undefined;
}

export function getViewState(path: string) {
  return viewStates.get(path) ?? null;
}
export function setViewState(path: string, vs: monaco.editor.ICodeEditorViewState | null) {
  viewStates.set(path, vs);
}

function attach(path: string, model: Model) {
  subs.get(path)?.dispose();
  subs.set(
    path,
    model.onDidChangeContent(() => {
      const dirty = model.getAlternativeVersionId() !== savedVersion.get(path);
      store().setBuffer(path, { dirty });
      if (dirty && currentProject) {
        store().pin(currentProject, tabKey("file", path));
        store().pin(currentProject, tabKey("diff", path));
      }
    }),
  );
}

function markSaved(path: string, model: Model, content: string) {
  savedVersion.set(path, model.getAlternativeVersionId());
  diskContent.set(path, content);
  pendingDisk.delete(path);
}

/** Replace the whole model content as one undoable edit, keeping cursor/scroll. */
function replaceContent(model: Model, content: string) {
  if (model.getValue() === content) return;
  model.pushStackElement();
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text: content }], () => null);
  model.pushStackElement();
}

/** Put other text into an open file, as an edit that can be undone. False when the file is not open as text. */
export function replaceText(path: string, content: string): boolean {
  const model = getModel(path);
  if (model) replaceContent(model, content);
  return !!model;
}

/** Load a file into a buffer (no-op if already loaded unless force). */
export function loadBuffer(projectId: ID, path: string, force = false): Promise<void> {
  setupMonaco();
  useBuffersFor(projectId);
  if (!force && (getModel(path) || isTerminal(path))) return Promise.resolve();
  const existing = inflight.get(path);
  if (existing) return existing;
  const p = (async () => {
    const language = languageForPath(path);
    if (!getModel(path)) store().setBuffer(path, { status: "loading", error: undefined, language });
    try {
      const fc = await rpc("fs.read", { projectId, path });
      if (currentProject !== projectId) return;
      if (fc.encoding === "base64") {
        const mime = imageMime(path);
        const size = Math.floor((fc.content.length * 3) / 4);
        if (mime) store().setBuffer(path, { status: "image", imageSrc: `data:${mime};base64,${fc.content}`, size, mtime: fc.mtime, language: "image" });
        else store().setBuffer(path, { status: "binary", size, mtime: fc.mtime, language: "binary" });
        return;
      }
      const lang = languageForPath(path, fc.language);
      let model = getModel(path);
      if (model) {
        replaceContent(model, fc.content);
      } else {
        const uri = fileUri(projectId, path);
        monaco.editor.getModel(uri)?.dispose();
        model = monaco.editor.createModel(fc.content, lang, uri);
        models.set(path, model);
        attach(path, model);
      }
      markSaved(path, model, fc.content);
      store().setBuffer(path, { status: "ready", dirty: false, diskChanged: null, error: undefined, mtime: fc.mtime, language: lang, size: fc.content.length });
    } catch (e) {
      if (currentProject !== projectId) return;
      if (getModel(path)) store().setBuffer(path, { diskChanged: "deleted" });
      else store().setBuffer(path, { status: "error", error: errMsg(e) });
    } finally {
      inflight.delete(path);
    }
  })();
  inflight.set(path, p);
  return p;
}

function isTerminal(path: string) {
  const b = store().buffers[path];
  return b?.status === "image" || b?.status === "binary";
}

/** Write the buffer to disk. Returns true on success. */
export async function saveBuffer(projectId: ID, path: string): Promise<boolean> {
  const model = getModel(path);
  if (!model) return false;
  const content = model.getValue();
  const version = model.getAlternativeVersionId();
  store().setBuffer(path, { saving: true });
  try {
    // Remember what we are writing first so the resulting fs.changed is recognised as ours.
    const prevDisk = diskContent.get(path);
    diskContent.set(path, content);
    try {
      const res = await rpc("fs.write", { projectId, path, content });
      savedVersion.set(path, version);
      pendingDisk.delete(path);
      store().setBuffer(path, {
        dirty: model.getAlternativeVersionId() !== version,
        diskChanged: null,
        mtime: res.mtime,
        saving: false,
      });
      return true;
    } catch (e) {
      if (prevDisk !== undefined) diskContent.set(path, prevDisk);
      throw e;
    }
  } catch (e) {
    store().setBuffer(path, { saving: false });
    throw e;
  }
}

/** React to an fs.changed event for an open path. */
export async function onDiskChanged(projectId: ID, path: string) {
  if (currentProject !== projectId) return;
  const model = getModel(path);
  const buf = store().buffers[path];
  if (!model) {
    if (buf) await loadBuffer(projectId, path, true);
    return;
  }
  let content: string;
  try {
    const fc = await rpc("fs.read", { projectId, path });
    if (fc.encoding !== "utf8") return;
    content = fc.content;
    store().setBuffer(path, { mtime: fc.mtime });
  } catch {
    store().setBuffer(path, { diskChanged: "deleted" });
    return;
  }
  if (currentProject !== projectId || model.isDisposed()) return;
  if (store().buffers[path]?.diskChanged === "deleted") store().setBuffer(path, { diskChanged: null });
  if (content === diskContent.get(path)) return;
  if (content === model.getValue()) {
    markSaved(path, model, content);
    store().setBuffer(path, { dirty: false, diskChanged: null });
    return;
  }
  const dirty = model.getAlternativeVersionId() !== savedVersion.get(path);
  if (!dirty) {
    replaceContent(model, content);
    markSaved(path, model, content);
    store().setBuffer(path, { dirty: false, diskChanged: null });
  } else {
    pendingDisk.set(path, content);
    store().setBuffer(path, { diskChanged: "modified" });
  }
}

/** Conflict bar: discard local edits and take the disk version. */
export async function reloadFromDisk(projectId: ID, path: string) {
  const model = getModel(path);
  const pending = pendingDisk.get(path);
  if (model && pending !== undefined) {
    replaceContent(model, pending);
    markSaved(path, model, pending);
    store().setBuffer(path, { dirty: false, diskChanged: null });
    return;
  }
  await loadBuffer(projectId, path, true);
}

/** Conflict bar: keep the local edits (the next save overwrites disk). */
export function keepMine(path: string) {
  const pending = pendingDisk.get(path);
  if (pending !== undefined) diskContent.set(path, pending);
  pendingDisk.delete(path);
  store().setBuffer(path, { diskChanged: null });
}

export function isDirty(path: string) {
  return !!store().buffers[path]?.dirty;
}

export function disposeBuffer(path: string) {
  subs.get(path)?.dispose();
  subs.delete(path);
  const m = models.get(path);
  if (m && !m.isDisposed()) m.dispose();
  models.delete(path);
  savedVersion.delete(path);
  diskContent.delete(path);
  pendingDisk.delete(path);
  viewStates.delete(path);
  store().dropBuffer(path);
}

export function disposeAll() {
  for (const p of [...models.keys()]) disposeBuffer(p);
  store().clearBuffers();
}

export function openBufferPaths(): string[] {
  return [...models.keys()];
}

/** Move buffers when a file/folder is renamed (keeps unsaved edits). */
export function renameBuffers(projectId: ID, from: string, to: string) {
  for (const p of [...models.keys()]) {
    if (p !== from && !p.startsWith(from + "/")) continue;
    const np = to + p.slice(from.length);
    const old = models.get(p)!;
    const value = old.getValue();
    const wasDirty = isDirty(p);
    const saved = diskContent.get(p);
    disposeBuffer(p);
    const uri = fileUri(projectId, np);
    monaco.editor.getModel(uri)?.dispose();
    const lang = languageForPath(np);
    const model = monaco.editor.createModel(saved ?? value, lang, uri);
    models.set(np, model);
    savedVersion.set(np, model.getAlternativeVersionId());
    diskContent.set(np, saved ?? value);
    attach(np, model);
    store().setBuffer(np, { status: "ready", dirty: false, language: lang });
    if (wasDirty) replaceContent(model, value);
  }
}
