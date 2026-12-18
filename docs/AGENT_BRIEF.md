# HipIDE – brief for build agents (READ FULLY FIRST)

HipIDE is a local, multi-agent "vibe coding" IDE (think T3 Code / Cursor / the Claude Code VS Code extension, but with a team of agents).
Users chat with one agent (solo thread) or a team (team thread: a lead agent plans, splits work into tasks, delegates to teammates who run in parallel and message each other and the user).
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
