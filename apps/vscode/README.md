# HipIDE for VS Code

Embeds the HipIDE web UI (multi-agent chat, tasks, editor, terminal, git) inside VS Code.

## Features
- **Activity bar view** "HipIDE" plus the **HipIDE: Open** command, which opens the UI in an editor tab.
- **Server health check** on `http://127.0.0.1:<hipide.port>/api/health`. If no server is running and `hipide.autoStartServer` is on, the extension starts one from `hipide.repoPath` with `node --import tsx apps/server/src/index.ts`. If `apps/web/dist` is missing, it first builds the web UI with `pnpm --filter @hipide/web build`. Server output goes to *Output → HipIDE*. A server the extension started is stopped when VS Code closes.
- **HipIDE: Open current folder as project**: registers the workspace folder through JSON-RPC `projects.create` over the server WebSocket. If a project already exists for that folder, it reuses it. The command is also in the Explorer folder context menu.
- Works in Remote / Codespaces: the iframe uses `vscode.env.asExternalUri`, so the port is forwarded automatically.

## Commands
`HipIDE: Open`, `HipIDE: Open current folder as project`, `HipIDE: Start server`, `HipIDE: Stop server`, `HipIDE: Open in browser`, `HipIDE: Reload`, `HipIDE: Show server logs`.

## Settings
| Setting | Default | |
|---|---|---|
| `hipide.port` | `4317` | Server port |
| `hipide.autoStartServer` | `true` | Start the server if it is not running |
| `hipide.repoPath` | `""` | HipIDE monorepo path (auto-detected when empty) |
| `hipide.nodePath` | `""` | Node 24+ binary (defaults to `node` on PATH) |

## Develop
```sh
node build.mjs            # → dist/extension.cjs (add --watch while developing)
pnpm --filter hipide-vscode package   # → .vsix (vsce)
```
To run it, open `apps/vscode` in VS Code and press F5 (Extension Development Host), or install the `.vsix`.
