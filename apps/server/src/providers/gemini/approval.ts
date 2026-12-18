/**
 * HipIDE approvals for Gemini CLI.
 *
 * Gemini CLI in headless mode cannot ask the user: tools whose policy decision is "ask_user" are simply DENIED.
 * To give "ask" / "auto-edit" agents real approvals we run the CLI with `--approval-mode yolo` and register a
 * `BeforeTool` command hook (system settings of the run). The hook is a tiny Node script that POSTs the hook
 * input ({tool_name, tool_input, ...}) to a per-run loopback HTTP endpoint; we decide (auto-allow read-only tools,
 * otherwise input.requestApproval) and answer {decision:"allow"|"deny", reason}.
 *
 * Hook protocol (docs/hooks/reference.md of the CLI): stdin JSON in, stdout JSON out, exit 0.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const HOOK_SCRIPT = `// HipIDE → Gemini CLI BeforeTool hook (generated). Forwards the hook input to HipIDE and prints its decision.
import http from "node:http";
const deny = (reason) => { process.stdout.write(JSON.stringify({ decision: "deny", reason })); process.exit(0); };
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (data += d));
process.stdin.on("end", () => {
  let url;
  try { url = new URL(process.env.HIPIDE_APPROVAL_URL || ""); } catch { return deny("HipIDE approval endpoint missing"); }
  const req = http.request(url, { method: "POST", headers: { "content-type": "application/json", "x-hipide-token": process.env.HIPIDE_APPROVAL_TOKEN || "" } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      try { JSON.parse(body); process.stdout.write(body); process.exit(0); } catch { deny("HipIDE approval failed (" + res.statusCode + ")"); }
    });
  });
  req.on("error", (e) => deny("HipIDE approval server unreachable: " + e.message));
  req.end(data || "{}");
});
`;

let scriptPath: string | null = null;

/** Writes (once per process) the hook script and returns its absolute path. */
export function approvalHookScript(): string {
  if (scriptPath && existsSync(scriptPath)) return scriptPath;
  const dir = path.join(os.tmpdir(), "hipide-gemini");
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, "approval-hook.mjs");
  let current = "";
  try {
    current = readFileSync(p, "utf8");
  } catch {
    /* missing */
  }
  if (current !== HOOK_SCRIPT) writeFileSync(p, HOOK_SCRIPT, "utf8");
  scriptPath = p;
  return p;
}

/** Shell command for the hook. Gemini CLI runs hooks with PowerShell on Windows and bash elsewhere. */
export function approvalHookCommand(): string {
  const node = process.execPath;
  const script = approvalHookScript();
  if (process.platform === "win32") {
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
    return `& ${q(node)} ${q(script)}`;
  }
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `${q(node)} ${q(script)}`;
}

export interface HookRequest {
  tool_name?: string;
  tool_input?: unknown;
  session_id?: string;
  [k: string]: unknown;
}

export interface ApprovalServer {
  url: string;
  token: string;
  close(): void;
}

/** Loopback HTTP endpoint for one run. `decide` must never throw (errors → deny). */
export async function startApprovalServer(decide: (req: HookRequest) => Promise<{ decision: "allow" | "deny"; reason?: string }>): Promise<ApprovalServer> {
  const token = randomBytes(24).toString("hex");
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.headers["x-hipide-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      if (body.length < 4 * 1024 * 1024) body += c;
    });
    req.on("end", () => {
      let parsed: HookRequest = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        /* keep empty */
      }
      decide(parsed)
        .catch((e) => ({ decision: "deny" as const, reason: `HipIDE approval error: ${(e as Error)?.message ?? e}` }))
        .then((d) => {
          const out = d.decision === "allow" ? { decision: "allow" } : { decision: "deny", reason: d.reason || "Người dùng đã từ chối thao tác này (denied by the user in HipIDE)." };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
        });
    });
  });
  // approvals may take as long as the user needs
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/approve`,
    token,
    close: () => {
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Built-in Gemini CLI tools that never modify anything. */
export const READ_ONLY_TOOLS = new Set([
  "read_file",
  "read_many_files",
  "list_directory",
  "glob",
  "grep_search",
  "search_file_content",
  "google_web_search",
  "web_fetch",
  "list_mcp_resources",
  "read_mcp_resource",
  "get_internal_docs",
  "write_todos",
  "ask_user",
  "activate_skill",
  "enter_plan_mode",
  "exit_plan_mode",
  "complete_task",
  "update_topic",
  "tracker_get_task",
  "tracker_list_tasks",
  "tracker_visualize",
  "tracker_create_task",
  "tracker_update_task",
  "tracker_add_dependency",
]);

/** File-editing tools auto-approved in "auto-edit" mode. */
export const EDIT_TOOLS = new Set(["write_file", "replace", "edit"]);
