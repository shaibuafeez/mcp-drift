import type { CheckReport, Finding, ServerReport } from "./types.js";

export function summarize(servers: ServerReport[]): CheckReport {
  const count = (s: Finding["severity"]) => servers.reduce((n, r) => n + r.findings.filter((f) => f.severity === s).length, 0);
  const breaking = count("breaking");
  const errors = servers.filter((s) => s.status === "error").length;
  // Breaking drift is the answer CI is waiting for. A server that could not be probed is a different failure.
  return { exitCode: breaking > 0 ? 1 : errors > 0 ? 2 : 0, breaking, warnings: count("warning"), errors, servers };
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export function formatReport(report: CheckReport): string {
  const width = Math.max(...report.servers.map((s) => s.name.length), 0);
  const lines: string[] = [];
  for (const s of report.servers) {
    const b = s.findings.filter((f) => f.severity === "breaking").length;
    const w = s.findings.length - b;
    const state =
      s.status === "error" ? `ERROR     ${s.error}`
      : s.status === "breaking" ? `BREAKING  ${plural(b, "breaking change")}${w ? `, ${plural(w, "warning")}` : ""}`
      : s.status === "warning" ? `warning   ${plural(w, "additive or minor change")}`
      : "ok";
    lines.push(`${s.name.padEnd(width)}  ${state}`);
    for (const f of s.findings) {
      lines.push(`  ${f.severity === "breaking" ? "BREAKING" : "warning "}  ${f.subject}: ${f.message}${f.label ? `  [${f.label}]` : ""}`);
    }
  }
  lines.push("");
  if (report.breaking) lines.push(`FAIL  ${plural(report.breaking, "breaking change")}${report.warnings ? `, ${plural(report.warnings, "warning")}` : ""}${report.errors ? `, ${plural(report.errors, "server")} not probed` : ""}. Fix the integration, then run \`mcp-drift snapshot\` and commit.`);
  else if (report.errors) lines.push(`ERROR  ${plural(report.errors, "server")} could not be probed. No drift verdict for ${report.errors === 1 ? "it" : "them"}.`);
  else if (report.warnings) lines.push(`PASS  no breaking changes. ${plural(report.warnings, "warning")}: run \`mcp-drift snapshot\` and commit to accept.`);
  else lines.push(`PASS  ${plural(report.servers.length, "server")} match${report.servers.length === 1 ? "es its snapshot" : " their snapshots"}.`);
  return lines.join("\n") + "\n";
}
