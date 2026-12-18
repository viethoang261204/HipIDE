import type { AppContext } from "../core/context.ts";
import type { Tool, ToolRegistry } from "./types.ts";

/**
 * In-memory tool registry.
 * forAgent() patterns:
 *  - "*"                → every tool
 *  - "read_file"        → exact name
 *  - "mcp__github__*"   → prefix wildcard
 *  - "@fs", "@shell"    → every tool of a category
 *  - "!bash"            → exclusion (applied after inclusions; "!@shell" and "!mcp__x__*" work too)
 */
export function createToolRegistry(ctx: Pick<AppContext, "log">): ToolRegistry {
  const tools = new Map<string, Tool>();

  const matches = (tool: Tool, pat: string): boolean => {
    if (pat === "*") return true;
    if (pat.startsWith("@")) return tool.category === pat.slice(1);
    if (pat.endsWith("*")) return tool.name.startsWith(pat.slice(0, -1));
    return tool.name === pat;
  };

  return {
    register(tool) {
      if (!tool?.name) throw new Error("tool must have a name");
      if (tools.has(tool.name)) ctx.log.debug(`tools: replacing ${tool.name}`);
      tools.set(tool.name, tool);
    },
    unregister(name) {
      tools.delete(name);
    },
    get(name) {
      return tools.get(name);
    },
    list() {
      return [...tools.values()];
    },
    forAgent(allowed) {
      const pats = (allowed ?? []).map((p) => String(p).trim()).filter(Boolean);
      const include = pats.filter((p) => !p.startsWith("!"));
      const exclude = pats.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
      if (!include.length) return [];
      return [...tools.values()].filter((t) => include.some((p) => matches(t, p)) && !exclude.some((p) => matches(t, p)));
    },
  };
}
