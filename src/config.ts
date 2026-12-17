import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SCENARIOS, type Config, type Scenario, type ServerEntry } from "./types.js";

export const DEFAULT_CONFIG = "mcp-drift.config.json";
export const DEFAULT_FIXTURE_PORT = 8765;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Replaces `${NAME}` from the environment. A missing variable is an error, never an empty header. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") throw new ConfigError(`environment variable ${name} is not set`);
    return v;
  });
}

export function parseConfig(raw: unknown): Config {
  if (!isRecord(raw)) throw new ConfigError("config must be a JSON object");
  if (!Array.isArray(raw.servers) || raw.servers.length === 0) throw new ConfigError("config.servers must be a non-empty list");
  const seen = new Set<string>();
  const servers = raw.servers.map((s, i): ServerEntry => {
    const at = `servers[${i}]`;
    if (!isRecord(s)) throw new ConfigError(`${at} must be an object`);
    if (typeof s.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s.name)) {
      throw new ConfigError(`${at}.name must use letters, digits, ".", "_" or "-" (it names the snapshot file)`);
    }
    if (seen.has(s.name)) throw new ConfigError(`${at}.name "${s.name}" is used twice`);
    seen.add(s.name);
    const entry: ServerEntry = { name: s.name };
    if (s.fixture !== undefined) {
      if (!isRecord(s.fixture)) throw new ConfigError(`${at}.fixture must be an object`);
      const { port, scenario } = s.fixture;
      if (port !== undefined && (!Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535)) {
        throw new ConfigError(`${at}.fixture.port must be a port number`);
      }
      if (scenario !== undefined && !SCENARIOS.includes(scenario as Scenario)) {
        throw new ConfigError(`${at}.fixture.scenario must be one of: ${SCENARIOS.join(", ")}`);
      }
      entry.fixture = { ...(port !== undefined && { port: port as number }), ...(scenario !== undefined && { scenario: scenario as Scenario }) };
    } else {
      if (typeof s.url !== "string") throw new ConfigError(`${at} needs a url (or a fixture)`);
      let u: URL;
      try {
        u = new URL(s.url);
      } catch {
        throw new ConfigError(`${at}.url is not a URL`);
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError(`${at}.url must be http or https`);
      entry.url = s.url;
    }
    if (s.mode !== undefined) {
      if (s.mode !== "auto" && s.mode !== "auth-only") throw new ConfigError(`${at}.mode must be "auto" or "auth-only"`);
      entry.mode = s.mode;
    }
    if (s.headers !== undefined) {
      if (!isRecord(s.headers) || Object.values(s.headers).some((v) => typeof v !== "string")) {
        throw new ConfigError(`${at}.headers must map header names to strings`);
      }
      entry.headers = s.headers as Record<string, string>;
    }
    return entry;
  });
  const timeoutMs = raw.timeoutMs === undefined ? 15_000 : raw.timeoutMs;
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) throw new ConfigError("config.timeoutMs must be a positive number");
  const snapshotDir = raw.snapshotDir === undefined ? "snapshots" : raw.snapshotDir;
  if (typeof snapshotDir !== "string" || snapshotDir === "") throw new ConfigError("config.snapshotDir must be a path");
  const retries = raw.retries === undefined ? 1 : raw.retries;
  if (typeof retries !== "number" || !Number.isInteger(retries) || retries < 0 || retries > 5) throw new ConfigError("config.retries must be a whole number from 0 to 5");
  return { snapshotDir, timeoutMs, retries, servers };
}

export function loadConfig(path: string, cwd: string = process.cwd()): Config {
  const file = resolve(cwd, path);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new ConfigError(`cannot read ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(raw);
}
