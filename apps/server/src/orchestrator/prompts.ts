/**
 * Prompt text for HipIDE agents: system prompt sections for solo / team threads,
 * task briefs and the coordinator's internal notices. Kept separate from team.ts so
 * the wording can be tuned without touching coordination logic.
 */
import type { AgentProfile, Project, Task, Thread } from "@hipide/shared";

export interface RosterEntry {
  agent: AgentProfile;
  busy: boolean;
  /** short live status line if busy */
  activity?: string;
  inThread: boolean;
  isLead: boolean;
  isSelf: boolean;
}

export interface SystemPromptInput {
  thread: Thread;
  agent: AgentProfile;
  project: Project;
  task: Task | null;
  /** results of the task's dependencies */
  dependencyTasks: Task[];
  roster: RosterEntry[];
  /** HipIDE orchestration tools granted for this run */
  orchestrationTools: string[];
  isLead: boolean;
  /** agent runs on a CLI provider (Claude Code / Codex / Gemini CLI): host tools come through MCP */
  isCliAgent: boolean;
  env: { platform: string; shell: string; date: string };
  locale: "vi" | "en";
  /** names of agents mentioned in the task creator etc. */
  taskCreatorName?: string | null;
}

const ROLE_HINT: Record<string, string> = {
  orchestrator: "plans, splits and delegates work, integrates results",
  planner: "designs the approach and breaks work into steps",
  coder: "implements features and fixes",
  reviewer: "reviews code for bugs, security and quality",
  tester: "writes/runs tests and verifies behaviour",
  researcher: "investigates docs, links, APIs and the codebase",
  designer: "UI/UX, styling and visual polish",
  custom: "general",
};

export function clip(s: string, max: number): string {
  if (!s) return "";
  return s.length <= max ? s : s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`;
}

function toolName(name: string, cli: boolean): string {
  return cli ? `mcp__hipide__${name}` : name;
}

function rosterBlock(roster: RosterEntry[]): string {
  const inThread = roster.filter((r) => r.inThread);
  const others = roster.filter((r) => !r.inThread && r.agent.enabled);
  const line = (r: RosterEntry) => {
    const tags: string[] = [r.agent.role];
    if (r.isLead) tags.push("lead");
    if (r.isSelf) tags.push("YOU");
    const state = r.busy ? `busy${r.activity ? ` – ${r.activity}` : ""}` : "idle";
    const desc = r.agent.description?.trim() || ROLE_HINT[r.agent.role] || "";
    return `- **${r.agent.name}** (${tags.join(", ")}; ${state}; id \`${r.agent.id}\`)${desc ? `: ${clip(desc, 300)}` : ""}`;
  };
  let out = inThread.map(line).join("\n");
  if (others.length) {
    out +=
      "\n\nOther available agents (not in this thread yet – delegating a task to one of them adds them to the thread):\n" +
      others.map(line).join("\n");
  }
  return out;
}

export function buildSystemPromptText(p: SystemPromptInput): string {
  const cli = p.isCliAgent;
  const T = (n: string) => `\`${toolName(n, cli)}\``;
  const has = (n: string) => p.orchestrationTools.includes(n);
  const sections: string[] = [];

  // 1. The agent's own persona
  const persona = p.agent.systemPrompt?.trim();
  sections.push(
    persona ||
      `You are ${p.agent.name}, a ${p.agent.role} agent (${ROLE_HINT[p.agent.role] ?? "general"}).${
        p.agent.description ? ` ${p.agent.description}` : ""
      }`,
  );

  // 2. Environment
  sections.push(
    [
      "# Environment (HipIDE)",
      `You are **${p.agent.name}** (role: ${p.agent.role}) working inside HipIDE, a local multi-agent coding IDE.`,
      `- Project: **${p.project.name}** — root \`${p.project.rootPath}\` (tool paths are relative to this root, use forward slashes).`,
      `- OS: ${p.env.platform}; shell for the bash tool: ${p.env.shell}.`,
      `- Today: ${p.env.date}.`,
      `- Thread: "${p.thread.title}" — mode **${p.thread.mode}**${p.thread.mode === "team" ? (p.isLead ? " (you are the LEAD)" : " (you are a teammate)") : ""}.`,
    ].join("\n"),
  );

  // 3. Language & style
  sections.push(
    [
      "# Communication",
      "- Reply in the same language the user writes in (Vietnamese users write Vietnamese → answer in natural Vietnamese; keep code, identifiers and commands in English).",
      p.locale === "vi" ? "- The UI locale is Vietnamese; default to Vietnamese when unsure." : "- Default to English when unsure.",
      "- Be concise and concrete. Use Markdown; show code in fenced blocks with a language tag; reference files as `path/to/file.ts:line`.",
      "- Do the work with tools instead of describing what you would do. Read files before editing them, keep edits minimal and consistent with the existing code style, and verify (build/test/run) when possible.",
      "- Never invent file contents, APIs or results. If something failed, say so plainly.",
    ].join("\n"),
  );

  // 4. Team
  if (p.thread.mode === "team" || p.orchestrationTools.length > 0) {
    const team: string[] = ["# Team"];
    team.push("Agents available to this thread:");
    team.push(rosterBlock(p.roster));
    team.push("");
    team.push("## How the team collaborates");
    team.push(
      "- Messages in the thread are shown to you as `[Name]: …` (teammates) and `[User]: …` (the human). `[A → you]` marks a private message addressed to you. Your own earlier turns appear as your assistant messages (tool calls summarised).",
    );
    team.push(
      "- Plain text you write is posted in the thread but does NOT wake anyone up. To get a teammate to act, use " +
        (has("delegate_task") ? `${T("delegate_task")} (for work) or ` : "") +
        `${T("message_agent")} (for questions/answers).`,
    );
    if (has("delegate_task")) {
      team.push(
        [
          "",
          "## Planning & delegation (you can delegate)",
          "1. First understand the request (read the relevant code/links quickly). Trivial requests (a question, a one-file change): just do them yourself — do not delegate for the sake of it.",
          `2. For larger work, split it into **small, concrete, independent chunks** that can run in parallel, and call ${T("delegate_task")} once per chunk (you may call it several times in one turn). Match each chunk to the teammate whose role fits best and who is idle; spread work across agents.`,
          "3. Every task description must be self-contained: goal, exact files/areas to touch (and which NOT to touch, to avoid two agents editing the same file), constraints, relevant context/links, and **acceptance criteria** (how to verify it is done).",
          `4. Use \`depends_on\` (task ids returned by ${T("delegate_task")}) when a task needs another's output; the dependent task starts automatically when its dependencies are done.`,
          `5. Never assign the same work twice. Check ${T("list_tasks")} before delegating more.`,
          "6. After delegating, end your turn with a brief plan for the user (who does what). You will be woken up automatically with a summary when the delegated tasks finish (or one fails) — do NOT poll or wait.",
          "7. When woken with results: integrate and **verify** (read the changed files, run build/tests), fix small gaps yourself or delegate follow-ups, then report to the user concisely: what was done, where, how it was verified, and anything left open.",
        ].join("\n"),
      );
    }
    team.push(
      [
        "",
        "## Rules",
        `- If you are blocked or need a decision, ask with ${T("message_agent")} (a teammate by name, or "user"). Ask early, not after guessing.`,
        `- Only message when there is something actionable. Do not reply to acknowledgements or "thanks"; do not chat back and forth.`,
        `- When working on a task, finish it with ${T("update_task")} (status done / failed / blocked) and a short result summary: what changed (files), how you verified it, open issues. That summary is what the delegator reads.`,
        "- Stay within your task's scope; don't rewrite files owned by other tasks. If you notice a problem outside your scope, tell the responsible agent or the lead.",
        has("report_to_user")
          ? `- ${T("report_to_user")} posts a visible note to the user (progress/final report). Keep it short.`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    sections.push(team.join("\n"));
  }

  // 5. Current task
  if (p.task) {
    sections.push(taskBrief(p.task, p.dependencyTasks, p.taskCreatorName ?? null, cli));
  }

  // 6. Links & attachments
  sections.push(
    [
      "# Links & attachments",
      "- Links the user pasted are already fetched (with whichever connected Google/GitHub account has access) and appear inline as `<link url=… title=… via=…>content</link>`. Use that content directly; do not claim you cannot open it.",
      `- For other URLs (or if a preview is truncated/missing) use ${T("read_link")} (Google Drive/Docs/Sheets/Slides, GitHub, web pages) or ${T("web_fetch")}. If a link shows an error, tell the user which account needs access.`,
      "- Attached files appear inline as `[Attached file: name]` blocks (text files) or as images; other files are noted by name only.",
    ].join("\n"),
  );

  if (cli) {
    sections.push(
      [
        "# Tool names",
        "You run inside a CLI agent. HipIDE host tools are exposed through the MCP server `hipide`, so they are named `mcp__hipide__<tool>` (e.g. `mcp__hipide__delegate_task`, `mcp__hipide__message_agent`, `mcp__hipide__update_task`, `mcp__hipide__read_link`). Use your built-in tools for files and shell.",
      ].join("\n"),
    );
  }

  return sections.filter(Boolean).join("\n\n");
}

export function taskBrief(task: Task, deps: Task[], creatorName: string | null, cli: boolean): string {
  const lines = [
    "# Your current task",
    `Task \`${task.id}\`: **${task.title}**${creatorName ? ` (assigned by ${creatorName})` : ""}`,
    "",
    task.description?.trim() || "(no description)",
  ];
  if (deps.length) {
    lines.push("", "## Results of the tasks this depends on");
    for (const d of deps) {
      lines.push(`- **${d.title}** [${d.status}]: ${clip(d.result?.trim() || "(no result summary)", 3000)}`);
    }
  }
  lines.push(
    "",
    `Focus on this task only. When finished call \`${cli ? "mcp__hipide__update_task" : "update_task"}\` with task_id \`${task.id}\`, status "done" (or "failed"/"blocked" with the reason) and a concise result summary (files changed, verification done, open issues).`,
  );
  return lines.join("\n");
}

export function taskTurnText(task: Task, deps: Task[], creatorName: string | null, cli: boolean): string {
  return `[HipIDE]: You have been assigned a task. Start working on it now.\n\n${taskBrief(task, deps, creatorName, cli)}`;
}

export function delegationMessageText(task: Task, assigneeName: string): string {
  return `@${assigneeName} New task: **${task.title}**\n\n${task.description}`;
}

export function taskCompletedText(task: Task, assigneeName: string): string {
  const icon = task.status === "done" ? "✅" : task.status === "failed" ? "❌" : task.status === "blocked" ? "⛔" : task.status === "cancelled" ? "⏹" : "📝";
  return `${icon} Task "${task.title}" — ${task.status} (by ${assigneeName})\n\n${clip(task.result?.trim() || "(no result summary)", 6000)}`;
}

export function batchSummaryText(tasks: Task[], nameOf: (id: string | null) => string, stillOpen: number): string {
  const done = tasks.filter((t) => t.status === "done").length;
  const bad = tasks.filter((t) => t.status === "failed" || t.status === "blocked").length;
  const head =
    stillOpen > 0
      ? `[HipIDE]: ${bad} delegated task(s) need your attention (${stillOpen} other task(s) still running).`
      : `[HipIDE]: All delegated tasks finished — ${done} done${bad ? `, ${bad} failed/blocked` : ""}.`;
  const body = tasks
    .map((t) => `- [${t.status}] "${t.title}" (${nameOf(t.assigneeAgentId)}, id ${t.id}): ${clip(t.result?.trim() || "(no summary)", 1500)}`)
    .join("\n");
  const tail =
    stillOpen > 0
      ? "Decide how to handle the problem (re-delegate with clearer instructions, fix it yourself, or ask the user). The other tasks continue."
      : "Now integrate and verify the results (read changed files, run build/tests), fix or re-delegate gaps, then give the user a concise final report in their language.";
  return `${head}\n${body}\n\n${tail}`;
}

export function agentMessageTurnHint(fromName: string): string {
  return `[HipIDE]: ${fromName} messaged you (see above). Act on it if needed; reply with message_agent only if they asked something.`;
}

export const LIMIT_TEXT = {
  hops: (n: number) =>
    `⚠️ Agents stopped auto-triggering each other: reached the limit of ${n} agent↔agent hops for this user message. Send a new message to continue.`,
  runs: (n: number) =>
    `⚠️ Run limit reached: ${n} agent runs for this user message. Send a new message to continue.`,
};
