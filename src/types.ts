/** Drift scenarios the local fixture server can play. `baseline` is the shape the committed snapshot holds. */
export const SCENARIOS = [
  "baseline",
  "tool-removed",
  "required-param-added",
  "param-type-changed",
  "tool-added",
  "optional-param-added",
  "scope-removed",
  "scope-added",
  "token-endpoint-changed",
  "pkce-removed",
  "authless",
  "token-required",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export interface ServerEntry {
  /** Snapshot file name: `<snapshotDir>/<name>.json`. */
  name: string;
  /** The server's Streamable HTTP endpoint. Not needed for a fixture entry. */
  url?: string;
  /** Extra request headers. `${NAME}` is replaced from the environment, so secrets stay out of the file. */
  headers?: Record<string, string>;
  /** `auto` (default) lists tools when the server allows it. `auth-only` records OAuth metadata and never asks for tools. */
  mode?: "auto" | "auth-only";
  /** Run the bundled fixture server in-process for this entry, for deterministic offline runs. */
  fixture?: { port?: number; scenario?: Scenario };
}

export interface Config {
  snapshotDir: string;
  timeoutMs: number;
  /** Extra attempts for a server that cannot be reached. Drift is never retried: it is an answer, not a failure. */
  retries: number;
  servers: ServerEntry[];
}

/** OAuth metadata as published by the server (RFC 9728) and its authorization server (RFC 8414 or OpenID discovery). */
export interface AuthSnapshot {
  resource: string | null;
  authorization_servers: string[];
  resource_scopes_supported: string[] | null;
  issuer: string | null;
  authorization_endpoint: string | null;
  token_endpoint: string | null;
  registration_endpoint: string | null;
  scopes_supported: string[] | null;
  code_challenge_methods_supported: string[] | null;
  /** True when `code_challenge_methods_supported` lists `S256`. */
  pkce_s256: boolean;
  /** True when a `registration_endpoint` is published (RFC 7591). */
  dynamic_client_registration: boolean;
}

export interface ToolSnapshot {
  name: string;
  description: string | null;
  inputSchema: Record<string, unknown>;
}

export interface Snapshot {
  snapshotVersion: 1;
  server: string;
  url: string;
  /** True when an unauthenticated request was answered with 401. */
  auth_required: boolean;
  /** Null when the server publishes no OAuth metadata. */
  auth: AuthSnapshot | null;
  /** Null when tools were not listed (auth-only mode, or the server wanted a token). Sorted by name. */
  tools: ToolSnapshot[] | null;
}

export type Severity = "breaking" | "warning";

export interface Finding {
  severity: Severity;
  /** Stable machine-readable kind, e.g. `tool-removed`. */
  code: string;
  /** `auth`, or `tool <name>`. */
  subject: string;
  message: string;
  /** Set on auth changes that invalidate tokens or consent a user already gave. */
  label?: "forced re-auth risk";
}

export type ServerStatus = "ok" | "warning" | "breaking" | "error";

export interface ServerReport {
  name: string;
  url: string | null;
  status: ServerStatus;
  findings: Finding[];
  error?: string;
}

export interface CheckReport {
  exitCode: 0 | 1 | 2;
  breaking: number;
  warnings: number;
  errors: number;
  servers: ServerReport[];
}
