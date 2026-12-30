// Types of stack.mjs for the TypeScript browser suite (apps/web/e2e).
export interface WebSpec {
  /** The name the server has in `Stack.webs`. */
  key: string;
  /** `socket` or `header:<name>` (apps/web/README.md, "Per-visitor rate limits through the proxy"). */
  clientIpSource: string;
}

export interface StackOptions {
  webs?: WebSpec[];
  /** Every output line of a started process, with its name. Never holds a secret (the programs scrub their logs). */
  onLog?: (name: string, line: string) => void;
}

export interface BootstrapInput {
  orgName: string;
  adminName: string;
  email: string;
  password: string;
}

export interface Stack {
  database: { name: string };
  api: { origin: string; port: number };
  webs: Record<string, { origin: string; port: number }>;
  trustedOrigins: string[];
  bootstrapAdmin(input: BootstrapInput): Promise<{ organizationId: string; userId: string }>;
  /** The last lines the API printed (scrubbed by the API's own logger). */
  apiLog(): string[];
  /** Stops only the processes this stack started, then drops the throwaway database. Safe to call twice. */
  stop(): Promise<void>;
}

export function startStack(options?: StackOptions): Promise<Stack>;
export function sweepDeadStacks(): Promise<void>;
export function dropThrowawayDatabase(name: string): Promise<void>;
export function createThrowawayDatabase(options?: { keep?: boolean }): Promise<{
  name: string;
  appUrl: string;
  authUrl: string;
  migratorUrl: string;
  dispose(): Promise<void>;
}>;
