import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProbeError, type ProbeOptions } from "./auth.js";
import { ConfigError, DEFAULT_CONFIG, DEFAULT_FIXTURE_PORT, expandEnv, loadConfig } from "./config.js";
import { diffSnapshots } from "./diff.js";
import { startFixture } from "./fixture.js";
import { stableJson } from "./normalize.js";
import { probeServer } from "./probe.js";
import { formatAnnotations, formatMarkdown, formatReport, summarize } from "./report.js";
import { SCENARIOS, type Config, type Scenario, type ServerEntry, type ServerReport, type Snapshot } from "./types.js";
import { VERSION } from "./version.js";

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** ANSI colour in the text report. */
  color: boolean;
}

const USAGE = `mcp-drift ${VERSION}

Usage:
  mcp-drift snapshot [options]   Probe every server and write snapshots/<server>.json
  mcp-drift check [options]      Probe every server and compare with the committed snapshots

Options:
  --config <path>     Config file (default: ${DEFAULT_CONFIG})
  --server <name>     Only this server. Repeat for more than one.
  --offline           Only the local fixture entries. Touches no network.
  --scenario <name>   Make the fixture play one upstream change: ${SCENARIOS.filter((s) => s !== "baseline").join(", ")}
  --json              (check) Print the report as JSON
  --help, --version

Exit codes for check:
  0  no breaking change (additive changes are printed as warnings)
  1  at least one breaking change
  2  a server could not be probed, a snapshot is missing, or the config is wrong
`;

interface Args {
  command: string | undefined;
  config: string;
  servers: string[];
  offline: boolean;
  json: boolean;
  scenario?: Scenario;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { command: undefined, config: DEFAULT_CONFIG, servers: [], offline: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new ConfigError(`${arg} needs a value`);
      return v;
    };
    if (arg === "--config") a.config = value();
    else if (arg === "--server") a.servers.push(value());
    else if (arg === "--offline") a.offline = true;
    else if (arg === "--json") a.json = true;
    else if (arg === "--scenario") {
      const s = value();
      if (!SCENARIOS.includes(s as Scenario)) throw new ConfigError(`unknown scenario "${s}". One of: ${SCENARIOS.join(", ")}`);
      a.scenario = s as Scenario;
    } else if (arg === "--help" || arg === "-h") a.command = "help";
    else if (arg === "--version" || arg === "-v") a.command = "version";
    else if (arg.startsWith("-")) throw new ConfigError(`unknown option ${arg}`);
    else if (a.command === undefined) a.command = arg;
    else throw new ConfigError(`unexpected argument "${arg}"`);
  }
  return a;
}

function select(config: Config, args: Args): ServerEntry[] {
  for (const name of args.servers) {
    if (!config.servers.some((s) => s.name === name)) throw new ConfigError(`no server named "${name}" in the config`);
  }
  const chosen = config.servers.filter((s) => (args.servers.length === 0 || args.servers.includes(s.name)) && (!args.offline || s.fixture));
  if (chosen.length === 0) throw new ConfigError(args.offline ? "--offline needs a fixture entry in the config" : "no servers selected");
  return chosen;
}

/** Tries again when a server cannot be reached. A server that answers is never asked twice. */
async function retrying<T>(retries: number, run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof ProbeError) || attempt >= retries) throw e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
}

/** Probes one entry. A fixture entry gets its own in-process server for the length of the probe. */
async function probeEntry(entry: ServerEntry, config: Config, args: Args, io: Io): Promise<Snapshot> {
  const options: ProbeOptions = { timeoutMs: config.timeoutMs };
  if (entry.headers) options.headers = Object.fromEntries(Object.entries(entry.headers).map(([k, v]) => [k, expandEnv(v, io.env)]));
  const mode = entry.mode ? { mode: entry.mode } : {};
  if (!entry.fixture) return retrying(config.retries, () => probeServer({ name: entry.name, url: entry.url!, ...mode }, options));
  const fixture = await startFixture({ port: entry.fixture.port ?? DEFAULT_FIXTURE_PORT, scenario: args.scenario ?? entry.fixture.scenario ?? "baseline" });
  try {
    return await probeServer({ name: entry.name, url: fixture.url, ...mode }, options);
  } finally {
    await fixture.close();
  }
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const snapshotPath = (config: Config, io: Io, name: string) => join(resolve(io.cwd, config.snapshotDir), `${name}.json`);

async function snapshot(config: Config, args: Args, io: Io): Promise<number> {
  if (args.scenario && args.scenario !== "baseline") throw new ConfigError("snapshot records the baseline; --scenario is for check");
  const entries = select(config, args);
  mkdirSync(resolve(io.cwd, config.snapshotDir), { recursive: true });
  const results = await Promise.all(entries.map((e) => probeEntry(e, config, args, io).then((snap) => ({ snap }), (error: unknown) => ({ error }))));
  let failed = 0;
  results.forEach((r, i) => {
    const entry = entries[i]!;
    if ("error" in r) {
      failed++;
      io.stderr(`${entry.name}  ERROR  ${reason(r.error)}\n`);
      return;
    }
    writeFileSync(snapshotPath(config, io, entry.name), stableJson(r.snap));
    const tools = r.snap.tools ? `${r.snap.tools.length} tools` : "tools not listed";
    io.stdout(`${entry.name}  wrote ${join(config.snapshotDir, entry.name + ".json")}  (${r.snap.auth ? "oauth metadata" : "no oauth metadata"}, ${tools})\n`);
  });
  return failed ? 2 : 0;
}

async function check(config: Config, args: Args, io: Io): Promise<number> {
  const entries = select(config, args);
  const servers = await Promise.all(
    entries.map(async (entry): Promise<ServerReport> => {
      const url = entry.url ?? null;
      const fail = (error: string): ServerReport => ({ name: entry.name, url, status: "error", findings: [], error });
      let before: Snapshot;
      try {
        before = JSON.parse(readFileSync(snapshotPath(config, io, entry.name), "utf8")) as Snapshot;
      } catch {
        return fail(`no snapshot at ${join(config.snapshotDir, entry.name + ".json")}; run \`mcp-drift snapshot\` and commit it`);
      }
      if (before.snapshotVersion !== 1) return fail(`snapshot version ${String(before.snapshotVersion)} is not supported by mcp-drift ${VERSION}`);
      let after: Snapshot;
      try {
        after = await probeEntry(entry, config, args, io);
      } catch (e) {
        return fail(reason(e));
      }
      const findings = diffSnapshots(before, after);
      const status = findings.some((f) => f.severity === "breaking") ? "breaking" : findings.length ? "warning" : "ok";
      return { name: entry.name, url: after.url, status, findings };
    }),
  );
  const report = summarize(servers);
  io.stdout(args.json ? JSON.stringify(report, null, 2) + "\n" : formatReport(report, { color: io.color }));
  // On GitHub Actions the findings also go where people look first: annotations on the run, and the job summary.
  if (io.env.GITHUB_ACTIONS === "true") {
    if (!args.json) io.stdout(formatAnnotations(report));
    if (io.env.GITHUB_STEP_SUMMARY) {
      try {
        appendFileSync(io.env.GITHUB_STEP_SUMMARY, formatMarkdown(report));
      } catch {
        // The summary is a convenience. Failing to write it must not change the verdict.
      }
    }
  }
  return report.exitCode;
}

/** Runs the CLI and returns its exit code. Never calls `process.exit`, so it can be driven from tests. */
export async function main(argv: string[], io: Partial<Io> = {}): Promise<number> {
  const full: Io = {
    stdout: io.stdout ?? ((t) => void process.stdout.write(t)),
    stderr: io.stderr ?? ((t) => void process.stderr.write(t)),
    cwd: io.cwd ?? process.cwd(),
    env: io.env ?? process.env,
    // Colour only for a person at a terminal, and never when NO_COLOR is set (no-color.org).
    color: io.color ?? (!io.stdout && !process.env.NO_COLOR && (process.stdout.isTTY === true || !!process.env.FORCE_COLOR)),
  };
  try {
    const args = parseArgs(argv);
    if (args.command === "version") return full.stdout(VERSION + "\n"), 0;
    if (args.command === undefined || args.command === "help") return full.stdout(USAGE), args.command ? 0 : 2;
    if (args.command !== "snapshot" && args.command !== "check") throw new ConfigError(`unknown command "${args.command}"`);
    const config = loadConfig(args.config, full.cwd);
    return args.command === "snapshot" ? await snapshot(config, args, full) : await check(config, args, full);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof ProbeError) {
      full.stderr(`mcp-drift: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}
