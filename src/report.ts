import type { CheckReport, Finding, ServerReport } from "./types.js";

export function summarize(servers: ServerReport[]): CheckReport {
  const count = (s: Finding["severity"]) => servers.reduce((n, r) => n + r.findings.filter((f) => f.severity === s).length, 0);
  const breaking = count("breaking");
  const errors = servers.filter((s) => s.status === "error").length;
  // Breaking drift is the answer CI is waiting for. A server that could not be probed is a different failure.
  return { exitCode: breaking > 0 ? 1 : errors > 0 ? 2 : 0, breaking, warnings: count("warning"), errors, servers };
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

const paint = (on: boolean) => {
  const wrap = (code: string) => (text: string) => (on ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { red: wrap("1;31"), yellow: wrap("33"), green: wrap("32"), magenta: wrap("35"), bold: wrap("1"), dim: wrap("2") };
};

function verdict(report: CheckReport): string {
  if (report.breaking) {
    return `FAIL  ${plural(report.breaking, "breaking change")}${report.warnings ? `, ${plural(report.warnings, "warning")}` : ""}${report.errors ? `, ${plural(report.errors, "server")} not probed` : ""}. Fix the integration, then run \`mcp-drift snapshot\` and commit.`;
  }
  if (report.errors) return `ERROR  ${plural(report.errors, "server")} could not be probed. No drift verdict for ${report.errors === 1 ? "it" : "them"}.`;
  if (report.warnings) return `PASS  no breaking changes. ${plural(report.warnings, "warning")}: run \`mcp-drift snapshot\` and commit to accept.`;
  return `PASS  ${plural(report.servers.length, "server")} match${report.servers.length === 1 ? "es its snapshot" : " their snapshots"}.`;
}

/** The report a person reads in a terminal or a CI log. */
export function formatReport(report: CheckReport, o: { color?: boolean } = {}): string {
  const c = paint(o.color ?? false);
  const width = Math.max(...report.servers.map((s) => s.name.length), 0);
  const lines: string[] = [];
  for (const s of report.servers) {
    const b = s.findings.filter((f) => f.severity === "breaking").length;
    const w = s.findings.length - b;
    const state =
      s.status === "error" ? `${c.red("ERROR   ")}  ${s.error}`
      : s.status === "breaking" ? `${c.red("BREAKING")}  ${plural(b, "breaking change")}${w ? `, ${plural(w, "warning")}` : ""}`
      : s.status === "warning" ? `${c.yellow("warning ")}  ${plural(w, "additive or minor change")}`
      : c.green("ok");
    lines.push(`${c.bold(s.name.padEnd(width))}  ${state}`);
    for (const f of s.findings) {
      const tag = f.severity === "breaking" ? c.red("BREAKING") : c.yellow("warning ");
      lines.push(`  ${tag}  ${f.subject}: ${f.message}${f.label ? `  ${c.magenta(`[${f.label}]`)}` : ""}`);
    }
  }
  const last = verdict(report);
  lines.push("", report.breaking || report.errors ? c.red(last) : report.warnings ? c.yellow(last) : c.green(last));
  return lines.join("\n") + "\n";
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The same report as Markdown, for a GitHub job summary or a pull request comment. */
export function formatMarkdown(report: CheckReport): string {
  const lines = ["## mcp-drift", "", `**${verdict(report).replace(/^(\w+) {2}/, "$1:** ")}`, "", "| Server | Status | Breaking | Warnings |", "|---|---|---|---|"];
  for (const s of report.servers) {
    const b = s.findings.filter((f) => f.severity === "breaking").length;
    lines.push(`| ${cell(s.name)} | ${s.status === "error" ? `error: ${cell(s.error ?? "")}` : s.status} | ${b} | ${s.findings.length - b} |`);
  }
  const drifted = report.servers.filter((s) => s.findings.length);
  if (drifted.length) lines.push("", "| Server | Severity | Where | Change |", "|---|---|---|---|");
  for (const s of drifted) {
    for (const f of s.findings) lines.push(`| ${cell(s.name)} | ${f.severity} | ${cell(f.subject)} | ${cell(f.message)}${f.label ? ` **(${f.label})**` : ""} |`);
  }
  return lines.join("\n") + "\n";
}

const escapeData = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (s: string) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** GitHub Actions workflow commands: one annotation per finding, so drift shows on the run page without opening a log. */
export function formatAnnotations(report: CheckReport): string {
  const lines: string[] = [];
  for (const s of report.servers) {
    if (s.status === "error") lines.push(`::error title=${escapeProperty(`mcp-drift: ${s.name} not probed`)}::${escapeData(s.error ?? "")}`);
    for (const f of s.findings) {
      const level = f.severity === "breaking" ? "error" : "warning";
      lines.push(`::${level} title=${escapeProperty(`mcp-drift: ${s.name}`)}::${escapeData(`${f.subject}: ${f.message}${f.label ? ` [${f.label}]` : ""}`)}`);
    }
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
