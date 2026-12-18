import type { AppContext } from "../../core/context.ts";
import type { Tool } from "../types.ts";
import { editFileTool, globTool, listDirTool, readFileTool, writeFileTool } from "./fs-tools.ts";
import { grepTool } from "./grep.ts";
import { bashTool, gitDiffTool, gitStatusTool } from "./shell-git.ts";
import { errMsg, fail } from "./util.ts";

export const builtinTools: Tool[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  globTool,
  grepTool,
  bashTool,
  gitStatusTool,
  gitDiffTool,
];

/** Wrap execute so thrown errors (bad input, sandbox escape, fs errors) become tool errors instead of crashing the run. */
function guarded(tool: Tool): Tool {
  return {
    ...tool,
    async execute(input, tctx) {
      try {
        return await tool.execute(input ?? {}, tctx);
      } catch (e) {
        return fail(`${tool.name} failed: ${errMsg(e)}`);
      }
    },
  };
}

export function registerBuiltinTools(ctx: AppContext): void {
  for (const t of builtinTools) ctx.tools.register(guarded(t));
  ctx.log.info(`tools: registered ${builtinTools.length} builtin tools`);
}
