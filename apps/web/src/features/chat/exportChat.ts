/** /export: the visible conversation as a Markdown file */
import type { Thread } from "@hipide/shared";
import { toast } from "sonner";
import { rpc } from "@/lib/rpc";
import { dataStore } from "@/stores/data";
import { prettyToolName, toolSummary } from "./utils";

export async function exportChat(thread: Thread) {
  try {
    const { messages } = await rpc("threads.get", { id: thread.id });
    const name = (id: string | null) => dataStore.get().agents.find((a) => a.id === id)?.name ?? "Agent";
    const out = [`# ${thread.title}`];
    for (const m of messages) {
      if (m.visibility !== "public" || m.role === "system") continue;
      const body = m.parts
        .map((p) => {
          if (p.type === "text") return p.text;
          if (p.type === "tool_call") return `- ${prettyToolName(p.tool)}: \`${toolSummary(p.tool, p.input).replace(/\s+/g, " ").slice(0, 200)}\``;
          if (p.type === "diff") return `\`\`\`diff\n${p.patch}\n\`\`\``;
          if (p.type === "attachment") return `[${p.name}]`;
          return p.type === "link" ? p.url : "";
        })
        .filter(Boolean)
        .join("\n\n");
      if (body) out.push(`## ${m.role === "user" ? "Bạn" : name(m.agentId)}, ${new Date(m.createdAt).toLocaleString("vi-VN")}`, body);
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([out.join("\n\n") + "\n"], { type: "text/markdown" }));
    a.download = `${thread.title.replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 60) || "chat"}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  } catch (e) {
    toast.error("Không xuất được chat", { description: (e as Error).message });
  }
}
