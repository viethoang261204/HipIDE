/**
 * Repository contracts. FROZEN during the parallel build. Implemented in src/db/repos.ts.
 * All methods are synchronous (node:sqlite DatabaseSync). Repos do NOT emit bus events;
 * the RPC handlers / services that call them do.
 */
import type {
  AgentProfile,
  AgentRun,
  Attachment,
  Connector,
  ID,
  Message,
  Project,
  ProviderAccount,
  Settings,
  Task,
  Thread,
  UsageRow,
  UsageThreadRow,
} from "@hipide/shared";

type New<T, K extends keyof T = never> = Omit<T, "id" | "createdAt" | "updatedAt" | K> & { id?: ID };

export interface Repos {
  projects: {
    list(): Project[];
    get(id: ID): Project | null;
    create(input: New<Project>): Project;
    remove(id: ID): void;
  };
  threads: {
    list(filter?: { projectId?: ID; includeArchived?: boolean }): Thread[];
    get(id: ID): Thread | null;
    create(input: New<Thread>): Thread;
    update(id: ID, patch: Partial<Omit<Thread, "id" | "createdAt">>): Thread;
    remove(id: ID): void;
  };
  messages: {
    listByThread(threadId: ID, opts?: { before?: number; limit?: number }): Message[];
    get(id: ID): Message | null;
    create(input: New<Message>): Message;
    update(id: ID, patch: Partial<Omit<Message, "id" | "threadId" | "createdAt">>): Message;
  };
  agents: {
    list(): AgentProfile[];
    get(id: ID): AgentProfile | null;
    create(input: New<AgentProfile>): AgentProfile;
    update(id: ID, patch: Partial<Omit<AgentProfile, "id" | "createdAt">>): AgentProfile;
    remove(id: ID): void;
  };
  tasks: {
    listByThread(threadId: ID): Task[];
    get(id: ID): Task | null;
    create(input: New<Task>): Task;
    update(id: ID, patch: Partial<Omit<Task, "id" | "threadId" | "createdAt">>): Task;
  };
  runs: {
    list(filter?: { threadId?: ID; activeOnly?: boolean }): AgentRun[];
    get(id: ID): AgentRun | null;
    create(input: Omit<AgentRun, "id"> & { id?: ID }): AgentRun;
    update(id: ID, patch: Partial<Omit<AgentRun, "id">>): AgentRun;
  };
  /** what each run consumed; kept when the chat is deleted */
  usage: {
    record(run: AgentRun, info: { thread: Thread; agent: AgentProfile; account: Pick<ProviderAccount, "id" | "label" | "kind">; model: string }): void;
    summary(filter: { since?: number; projectId?: ID }): { rows: UsageRow[]; threads: UsageThreadRow[] };
  };
  /** secrets (api keys) are NOT stored here – use ctx.secrets with key `account:<id>` */
  accounts: {
    list(): ProviderAccount[];
    get(id: ID): ProviderAccount | null;
    create(input: New<ProviderAccount>): ProviderAccount;
    update(id: ID, patch: Partial<Omit<ProviderAccount, "id" | "createdAt">>): ProviderAccount;
    remove(id: ID): void;
  };
  /** tokens are NOT stored here – use ctx.secrets with key `connector:<id>` */
  connectors: {
    list(): Connector[];
    get(id: ID): Connector | null;
    create(input: New<Connector>): Connector;
    update(id: ID, patch: Partial<Omit<Connector, "id" | "createdAt">>): Connector;
    remove(id: ID): void;
  };
  attachments: {
    get(id: ID): (Attachment & { path: string }) | null;
    create(input: Omit<Attachment, "id" | "createdAt"> & { path: string; id?: ID }): Attachment & { path: string };
  };
  /** "allow-always" approval memory */
  approvalRules: {
    isAllowed(agentId: ID, tool: string): boolean;
    allow(agentId: ID, tool: string): void;
  };
  settings: {
    get(): Settings;
    update(patch: Partial<Settings>): Settings;
  };
  /** generic key/value for modules that need small persistent state */
  kv: {
    get<T = unknown>(key: string): T | null;
    set(key: string, value: unknown): void;
    delete(key: string): void;
  };
}
