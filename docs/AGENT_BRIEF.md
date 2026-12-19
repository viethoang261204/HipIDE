# HipIDE – brief for build agents (READ FULLY FIRST)

HipIDE is a local, multi-agent "vibe coding" IDE (think T3 Code / Cursor / the Claude Code VS Code extension, but with a team of agents).
Users chat with one agent (solo thread) or a team (team thread: a group chat of equals; every member answers the user, members wake each other with @Name, claim work on a shared task board, and start working in parallel once everybody has finished talking).
Agents connect two ways:
1. **API key** (Anthropic API, any OpenAI-compatible relay bought from a 3rd-party site – OpenRouter, DeepSeek, proxies – with custom base URL, Gemini API key).
2. **Own account / subscription** by wrapping the official CLIs that the user logs into: Claude Code (Claude Pro/Max) via `@anthropic-ai/claude-agent-sdk`, Codex CLI (ChatGPT plan) via `codex` / `@openai/codex-sdk`, Gemini CLI (Google account). Multiple accounts of the same kind are supported by giving each account its own config dir (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`/HOME) stored in `account.options.configDir`.
Connectors (like claude.ai connectors): multiple Google accounts (OAuth) so that any Google Drive/Docs/Sheets/Slides link the user pastes is read with whichever connected account has access; GitHub token; generic web pages; any MCP server (stdio or HTTP).

## Stack
- pnpm monorepo, Node 24, TypeScript (strict), ESM. Node 24 has built-in `node:sqlite` (DatabaseSync) – use it, no native sqlite dep.
- `packages/shared/src/index.ts` – ALL shared types + the full RPC method/event map. **Read it.**
- `apps/server` – Fastify 5 + @fastify/websocket. One WebSocket at `/ws` carries RPC (`{id,method,params}` → `{id,result|error}`) and push events (`{event,data}`). Run with `tsx`.
  - `src/index.ts` – wiring (read it: it fixes the factory names you must export).
  - `src/core/context.ts` – `AppContext` + service interfaces. `src/db/types.ts` – repos. `src/providers/types.ts` – provider contract. `src/tools/types.ts` – tool contract. `src/orchestrator/types.ts` – engine↔team contract. `src/connectors/google/types.ts`.
- `apps/web` – React 19 + Vite 8 + Tailwind v4 (tokens in `src/index.css`: bg-bg, bg-panel, bg-elev, bg-hover, border-line, text-fg, text-muted, text-faint, text-accent, accent-2, ok/warn/err), zustand, lucide-react icons, Monaco, xterm, react-markdown, react-resizable-panels, cmdk, sonner, @xyflow/react.
  - `src/lib/rpc.ts` – typed `rpc(method, params)`, `onEvent`, `useEvent`, `onReconnect`, `uploadAttachment`, `httpBase`.
  - `src/stores/app.ts` – global UI state (`useApp`: projectId, threadId, view, rightPanel, openFile(...)...).
  - `src/components/ui/index.tsx` – Button, Input, Textarea, Select, Label, Badge, Spinner, Modal, Tabs, Empty, AgentAvatar, cn, toast.
  - Import alias `@/` = `apps/web/src/`.
- `apps/desktop` – Electron shell. `apps/vscode` – VS Code extension embedding the web UI.

## FROZEN files (do NOT edit; if you truly need a change, work around it locally and describe the needed change in your final report)
`packages/shared/src/index.ts`, `apps/server/src/index.ts`, `apps/server/src/core/context.ts`, `apps/server/src/db/types.ts`, `apps/server/src/providers/types.ts`, `apps/server/src/tools/types.ts`, `apps/server/src/orchestrator/types.ts`, `apps/server/src/connectors/google/types.ts`, `apps/web/src/lib/rpc.ts`, `apps/web/src/stores/app.ts`, `apps/web/src/components/ui/index.tsx`, `apps/web/src/main.tsx`, all `package.json`, `pnpm-workspace.yaml`, `tsconfig*.json`.

## Rules
- ~20 agents are writing in this repo AT THE SAME TIME. Only create/edit files inside YOUR owned paths (listed in your task). Never delete or rewrite other people's files. Never run `git` commands that change state (no commit, checkout, stash, reset, add).
- **Do not install packages** (`pnpm add/install` is forbidden – it would clobber the shared lockfile). Everything listed in the package.json files is already installed. If something is missing, implement without it, and list it in your report.
- Other modules are being written in parallel and may not exist yet. Code against the frozen interfaces only. To typecheck your own files you can run `npx tsc -p apps/server/tsconfig.json --noEmit 2>&1 | grep <your-path>` (or apps/web) – ignore errors in files you don't own.
- Windows 11 is the dev machine (paths with backslashes, `cmd`/PowerShell shells) but code must be cross-platform. Use `path` / `node:path`, normalise relative paths to posix in the API.
- Secrets (API keys, OAuth tokens) only via `ctx.secrets` (key conventions: `account:<id>`, `connector:<id>`, `google:oauth-client`). Never log them, never send them to the client.
- Emit bus events (`ctx.bus.emit`) after mutating state so every open UI updates live.
- Quality bar: production-grade, complete, no TODO stubs for core behaviour, good error messages (Vietnamese UI copy is welcome but English is fine), robust to failures (a broken provider must not crash the server).
- UI bar: modern, dense, polished dark UI like Cursor / T3 Code / Linear. Smooth streaming, keyboard friendly, empty states, loading states.
- When done, reply with a SHORT report: files created, what works, anything stubbed, any changes you need in frozen files or from other modules.

## Cross-module conventions (everyone relies on these)
- **Message streaming:** the engine emits `message.created` when an agent message starts (streaming=true), `message.updated` (full message) whenever the *structure* changes (a part is added, a tool_call status/output changes, streaming ends, usage set), and `message.delta` only to append text to an EXISTING part (`parts[partIndex]`: text/thinking → `.text += delta`; tool_call → `.output += delta`). Clients ignore a delta whose partIndex is out of range (the next `message.updated` repairs state).
- **Link content:** when a user message contains URLs (or `chat.send.links`), the engine resolves them via `ctx.connectors.resolveLink` and stores a `link` part with `title`, `via` (e.g. "google:abc@gmail.com"), and `preview` = the fetched content (≤ 40k chars). `buildHistory` must include link previews as text for the model. Failures set `link.error`.
- **Host MCP server name** for CLI agents is `hipide`, so in Claude Code its tools appear as `mcp__hipide__<tool>`.
- **Orchestration tool names** (registered by the team module): `claim_task` (team threads), `delegate_task`, `message_agent`, `list_agents`, `list_tasks`, `update_task`, `report_to_user`. Web tools: `read_link`, `web_fetch`, `web_search`. Builtin tools: `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `bash`, `git_status`, `git_diff`. MCP connector tools: `mcp__<server-slug>__<tool>`. Google: `gdrive_search`, `gdrive_read`. GitHub: `github_read`.
- **Account choice:** an agent with `accountId=null` uses `settings.defaultAccountId` (kv) or else the first account with status "connected"; `model=null` uses `account.defaultModel` or the provider's first model.
- **Shell on Windows:** `ctx.workspace.exec` runs commands with bash when available (Git Bash `C:\Program Files\Git\bin\bash.exe`), otherwise PowerShell. The `bash` tool description must say which.

## Web data store – `apps/web/src/stores/data.ts` (owned by the shell agent; everyone else just imports it)
```ts
export function useProjects(): Project[];
export function useProject(id: ID | null): Project | undefined;
export function useThreads(projectId: ID | null): Thread[];        // sorted pinned → updatedAt desc
export function useThread(id: ID | null): Thread | undefined;
export function useAgents(): AgentProfile[];
export function useAgent(id: ID | null): AgentProfile | undefined;
export function useAccounts(): ProviderAccount[];
export function useConnectors(): Connector[];
export function useSettings(): Settings | null;
export function useRuns(threadId?: ID | null): AgentRun[];          // active + recent runs, live via run.updated
export function useApprovals(threadId?: ID | null): ApprovalRequest[]; // pending approvals, live
```
All live-updated from bus events and refetched on reconnect.

## Web component entry points (fixed names, each owned by one agent)
- `@/app/App` → `App` (shell)
- `@/features/chat/ChatView` → `ChatView({ threadId }: { threadId: ID })`
- `@/features/agents/AgentsPanel` → `AgentsPanel({ threadId }: { threadId: ID | null })` (right panel: live roster + runs)
- `@/features/agents/AgentsManager` → `AgentsManager()` (settings tab: CRUD agents)
- `@/features/agents/AgentEditor` → `AgentEditor({ agentId, open, onClose }: { agentId: ID | null; open: boolean; onClose(): void })` (null = create)
- `@/features/tasks/TaskBoard` → `TaskBoard({ threadId, compact }: { threadId: ID | null; compact?: boolean })`
- `@/features/editor/EditorArea` → `EditorArea()`; `@/features/editor/FileExplorer` → `FileExplorer()`
- `@/features/terminal/TerminalPanel` → `TerminalPanel()`; `@/features/git/GitPanel` → `GitPanel()`
- `@/features/settings/SettingsView` → `SettingsView()`

## Round 2 notes
- Round 1 agents were interrupted mid-work. Their partial files are on disk (and committed). If you are a round-2 agent: FIRST inspect everything already in your owned paths, keep what is good, finish what is missing, fix what is broken. Don't start over.
- `npx tsc` does NOT work here. Typecheck with: `apps/server/node_modules/.bin/tsc -p apps/server/tsconfig.json --noEmit` and `apps/web/node_modules/.bin/tsc -p apps/web/tsconfig.json --noEmit` (grep for your paths).
- Already finished (don't touch): core/ (#01), tools/mcp-bridge.ts + tools/web/ (#11), connectors/google/ (#12), features/settings/ (#19).
