import { useEffect, useState } from "react";
import { create } from "zustand";
import { Markdown } from "@/features/chat/Markdown";
import { getModel } from "@/features/editor/buffers";

export const isMarkdown = (path: string) => /\.(md|markdown|mdx)$/i.test(path);
export const usePreview = create<{ on: boolean }>()(() => ({ on: false }));

export function MarkdownPreview({ path }: { path: string }) {
  const [text, setText] = useState(() => getModel(path)?.getValue() ?? "");
  useEffect(() => {
    const model = getModel(path);
    if (!model) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    setText(model.getValue());
    const d = model.onDidChangeContent(() => {
      clearTimeout(t);
      t = setTimeout(() => !model.isDisposed() && setText(model.getValue()), 150);
    });
    return () => {
      clearTimeout(t);
      d.dispose();
    };
  }, [path]);
  return (
    <div data-md-preview="" className="h-full overflow-auto border-l border-line px-6 py-4">
      {/* front matter is settings, not text */}
      <Markdown text={text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")} />
    </div>
  );
}
