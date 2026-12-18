import { memo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy, ExternalLink, FileInput, FileCode2 } from "lucide-react";
import { useApp } from "@/stores/app";
import { rpc } from "@/lib/rpc";
import { cn, toast } from "@/components/ui";
import { looksLikePath, normalizePath, useChatCtx } from "./utils";

/* remark plugin: ```ts:src/app.ts  → lang "ts", meta "src/app.ts" */
function remarkCodePath() {
  return (tree: any) => {
    const walk = (node: any) => {
      if (node.type === "code" && typeof node.lang === "string" && node.lang.includes(":")) {
        const idx = node.lang.indexOf(":");
        const path = node.lang.slice(idx + 1);
        node.lang = node.lang.slice(0, idx) || null;
        node.meta = [path, node.meta].filter(Boolean).join(" ");
      }
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(tree);
  };
}

function hastText(node: any): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  if (Array.isArray(node.children)) return node.children.map(hastText).join("");
  return "";
}

const FIRST_LINE_PATH = /^\s*(?:\/\/|#|--|;|<!--|\/\*)\s*(?:file(?:name)?:|path:)?\s*([\w@./\\-]+\.[A-Za-z0-9]{1,8})\s*(?:-->|\*\/)?\s*$/i;

function detectPath(meta: string | undefined, code: string): string | null {
  if (meta) {
    for (const tok of meta.split(/\s+/)) {
      const t = tok.replace(/^(?:file|path|title)=["']?|["']$/g, "");
      if (looksLikePath(t)) return normalizePath(t);
    }
  }
  const first = code.split("\n", 1)[0] ?? "";
  const m = FIRST_LINE_PATH.exec(first);
  if (m && looksLikePath(m[1]!)) return normalizePath(m[1]!);
  return null;
}

export function CopyButton({ text, className, label }: { text: string; className?: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={cn("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted hover:text-fg hover:bg-hover transition-colors", className)}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          },
          () => toast.error("Không copy được"),
        );
      }}
      title="Copy"
    >
      {done ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3" />}
      {label && <span>{done ? "Copied" : label}</span>}
    </button>
  );
}

function CodeBlock({ lang, meta, code, children }: { lang: string | null; meta?: string; code: string; children: ReactNode }) {
  const { projectId } = useChatCtx();
  const openFile = useApp((s) => s.openFile);
  const path = detectPath(meta, code);
  const lines = code.split("\n").length;
  const [expanded, setExpanded] = useState(false);
  const long = lines > 28;

  const writeToFile = async () => {
    if (!projectId || !path) return;
    if (!window.confirm(`Ghi đè nội dung khối code này vào "${path}"?`)) return;
    try {
      await rpc("fs.write", { projectId, path, content: code.endsWith("\n") ? code : code + "\n" });
      toast.success(`Đã ghi ${path}`, { action: { label: "Mở", onClick: () => openFile(path) } });
    } catch (e) {
      toast.error(`Không ghi được ${path}`, { description: (e as Error).message });
    }
  };

  return (
    <div className="chat-code group/code my-2 overflow-hidden rounded-lg border border-line bg-[#202125]">
      <div className="flex h-7 items-center gap-2 border-b border-line/70 bg-elev/60 px-2.5 text-[11px] text-muted">
        <FileCode2 className="h-3 w-3 text-faint" />
        <span className="font-mono">{lang ?? "text"}</span>
        {path && (
          <button type="button" className="truncate font-mono text-accent-2 hover:underline" onClick={() => openFile(path)} title="Open in editor">
            {path}
          </button>
        )}
        <div className="ml-auto flex items-center gap-0.5 opacity-70 group-hover/code:opacity-100">
          {path && projectId && (
            <>
              <button type="button" onClick={() => openFile(path)} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg" title="Open in editor">
                <ExternalLink className="h-3 w-3" /> Open
              </button>
              <button type="button" onClick={writeToFile} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg" title="Insert into file (overwrite)">
                <FileInput className="h-3 w-3" /> Insert into file
              </button>
            </>
          )}
          <CopyButton text={code} label="Copy" />
        </div>
      </div>
      <pre className={cn("chat-scroll overflow-auto px-3 py-2.5", long && !expanded && "max-h-[420px]")}>{children}</pre>
      {long && (
        <button type="button" onClick={() => setExpanded((v) => !v)} className="w-full border-t border-line/70 py-1 text-[11px] text-muted hover:bg-hover hover:text-fg">
          {expanded ? "Thu gọn" : `Xem toàn bộ ${lines} dòng`}
        </button>
      )}
    </div>
  );
}

function InlineCode({ children }: { children?: ReactNode }) {
  const openFile = useApp((s) => s.openFile);
  const text = typeof children === "string" ? children : Array.isArray(children) && children.every((c) => typeof c === "string") ? children.join("") : null;
  const m = text ? /^(.+?)(?::(\d+))?(?::\d+)?$/.exec(text) : null;
  if (text && m && looksLikePath(m[1]!)) {
    const path = normalizePath(m[1]!);
    const line = m[2] ? Number(m[2]) : undefined;
    return (
      <code className="cursor-pointer text-accent-2 hover:underline" title="Open in editor" onClick={() => openFile(path, { line })}>
        {children}
      </code>
    );
  }
  return <code>{children}</code>;
}

const components: Components = {
  pre({ node, children }) {
    const codeEl = (node as any)?.children?.[0];
    const cls: string[] = codeEl?.properties?.className ?? [];
    const langCls = cls.find((c) => typeof c === "string" && c.startsWith("language-"));
    const lang = langCls ? langCls.slice(9) : null;
    const meta = codeEl?.data?.meta as string | undefined;
    const code = hastText(codeEl).replace(/\n$/, "");
    return (
      <CodeBlock lang={lang} meta={meta} code={code}>
        {children}
      </CodeBlock>
    );
  },
  code({ className, children }) {
    if (className) return <code className={className}>{children}</code>;
    return <InlineCode>{children}</InlineCode>;
  },
  a({ href, children }) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  },
};

const remarkPlugins = [remarkGfm, remarkCodePath];
const rehypePlugins: any[] = [[rehypeHighlight, { detect: false }]];

export const Markdown = memo(function Markdown({ text, streaming, className }: { text: string; streaming?: boolean; className?: string }) {
  return (
    <div className={cn("chat-md text-fg", streaming && "chat-streaming", className)}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
