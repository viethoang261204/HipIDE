/**
 * HipIDE server entry. Wiring order matters – keep it.
 * Module owners implement the imported factories with exactly these names/signatures.
 */
import type { AppContext } from "./core/context.ts";
import { loadConfig, createCore, startServer } from "./core/bootstrap.ts";
import { createRepos, registerDbRpc, seedDefaults, syncMembers } from "./db/index.ts";
import { createProviderRegistry, registerProviderRpc } from "./providers/index.ts";
import { createToolRegistry, registerBuiltinTools } from "./tools/index.ts";
import { createMcpBridge, registerWebTools } from "./tools/mcp-bridge.ts";
import { createConnectorService, registerConnectorRpc } from "./connectors/index.ts";
import { createWorkspaceService, registerWorkspaceRpc } from "./workspace/index.ts";
import { registerExtensionRpc } from "./extensions/index.ts";
import { createOrchestrator } from "./orchestrator/index.ts";

async function main() {
  const config = loadConfig();
  // core: config, log, db, bus, rpc, http, secrets
  const ctx = (await createCore(config)) as AppContext;

  ctx.repos = createRepos(ctx.db);
  seedDefaults(ctx);
  syncMembers(ctx);

  ctx.tools = createToolRegistry(ctx);
  ctx.workspace = createWorkspaceService(ctx);
  ctx.providers = createProviderRegistry(ctx); // registers all provider kinds
  ctx.connectors = createConnectorService(ctx); // also creates google connector, MCP clients
  ctx.mcpBridge = createMcpBridge(ctx); // mounts /mcp/:token
  ctx.orchestrator = createOrchestrator(ctx); // engine + team coordinator, chat/tasks/runs RPC, orchestration tools

  registerBuiltinTools(ctx); // fs / shell / git / search / edit tools
  registerWebTools(ctx); // read_link, web_fetch

  registerDbRpc(ctx);
  registerProviderRpc(ctx);
  registerConnectorRpc(ctx);
  registerWorkspaceRpc(ctx);
  registerExtensionRpc(ctx);

  await ctx.connectors.refreshMcpTools().catch((e) => ctx.log.warn("mcp refresh failed", e));
  await startServer(ctx);
}

main().catch((err) => {
  console.error("[hipide] fatal", err);
  process.exit(1);
});
