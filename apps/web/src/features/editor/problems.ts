/** Errors and warnings Monaco found in the open files. */
import { create } from "zustand";
import { monaco } from "./monaco";

export interface Problem {
  path: string;
  line: number;
  col: number;
  error: boolean;
  message: string;
  source?: string;
}
export const useProblems = create<{ list: Problem[] }>()(() => ({ list: [] }));

let started = false;
export function startProblems() {
  if (started) return;
  started = true;
  const read = () => {
    const list = monaco.editor
      .getModelMarkers({})
      .filter((m) => m.resource.scheme === "file" && m.severity >= monaco.MarkerSeverity.Warning)
      .map((m): Problem => ({ path: m.resource.path.split("/").slice(2).join("/"), line: m.startLineNumber, col: m.startColumn, error: m.severity === monaco.MarkerSeverity.Error, message: m.message, source: m.source ?? m.owner }));
    list.sort((a, b) => a.path.localeCompare(b.path) || Number(b.error) - Number(a.error) || a.line - b.line);
    useProblems.setState({ list });
  };
  monaco.editor.onDidChangeMarkers(read);
  monaco.editor.onWillDisposeModel(() => setTimeout(read));
}
