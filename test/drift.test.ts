import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  authorizationServerUrls,
  diffSnapshots,
  expandEnv,
  main,
  parseConfig,
  probeServer,
  protectedResourceUrls,
  resourceMetadataFromChallenge,
  stableJson,
  startFixture,
  type CheckReport,
  type Fixture,
  type Scenario,
  type Snapshot,
} from "../src/index.js";

let dir: string;
let fixture: Fixture;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-drift-"));
  fixture = await startFixture();
  writeFileSync(join(dir, "mcp-drift.config.json"), JSON.stringify({ servers: [{ name: "fixture", url: fixture.url }] }));
});

afterEach(async () => {
  await fixture.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs the CLI in-process against the temp directory and returns what it printed and its exit code. */
async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, { cwd: dir, stdout: (t) => (out += t), stderr: (t) => (err += t), env: {} });
  return { code, out, err };
}

/** Snapshot the baseline, let upstream change, and check. */
async function drift(scenario: Scenario) {
  expect((await run("snapshot")).code).toBe(0);
  fixture.setScenario(scenario);
  const text = await run("check");
  const json = await run("check", "--json");
  expect(json.code).toBe(text.code);
  return { ...text, report: JSON.parse(json.out) as CheckReport };
}

const codes = (r: CheckReport, severity: "breaking" | "warning") => r.servers[0]!.findings.filter((f) => f.severity === severity).map((f) => f.code);

describe("check against a committed snapshot", () => {
  it("passes with exit 0 and no findings when the server matches its snapshot", async () => {
    const { code, out, report } = await drift("baseline");
    expect(code).toBe(0);
    expect(report).toMatchObject({ exitCode: 0, breaking: 0, warnings: 0, errors: 0 });
    expect(report.servers[0]).toMatchObject({ name: "fixture", status: "ok", findings: [] });
    expect(out).toContain("PASS  1 server matches its snapshot.");
  });

  it("fails with exit 1 when a tool is removed", async () => {
    const { code, out, report } = await drift("tool-removed");
    expect(code).toBe(1);
    expect(codes(report, "breaking")).toEqual(["tool-removed"]);
    expect(out).toContain("BREAKING  tool create_ticket: tool removed");
  });

  it("fails with exit 1 when an existing tool gains a required parameter", async () => {
    const { code, out, report } = await drift("required-param-added");
    expect(code).toBe(1);
    expect(codes(report, "breaking")).toEqual(["required-param-added"]);
    expect(out).toContain("new required parameter `workspace`");
  });

  it("fails with exit 1 when a parameter's type changes", async () => {
    const { code, report } = await drift("param-type-changed");
    expect(code).toBe(1);
    expect(report.servers[0]!.findings[0]).toMatchObject({ severity: "breaking", code: "type-changed", subject: "tool search_docs" });
  });

  it("only warns, with exit 0, when a tool is added", async () => {
    const { code, out, report } = await drift("tool-added");
    expect(code).toBe(0);
    expect(report.breaking).toBe(0);
    expect(codes(report, "warning")).toEqual(["tool-added"]);
    expect(report.servers[0]!.status).toBe("warning");
    expect(out).toContain("warning   tool list_pages: new tool");
    expect(out).toContain("PASS  no breaking changes.");
  });

  it("only warns, with exit 0, when an optional parameter or a scope is added", async () => {
    const param = await drift("optional-param-added");
    expect(param.code).toBe(0);
    expect(codes(param.report, "warning")).toEqual(["optional-param-added"]);
    fixture.setScenario("baseline");
    const scope = await drift("scope-added");
    expect(scope.code).toBe(0);
    expect(scope.report.breaking).toBe(0);
    expect(codes(scope.report, "warning")).toEqual(["scope-added", "scope-added"]);
  });

  it("fails with exit 1, labelled forced re-auth risk, when a scope is removed", async () => {
    const { code, out, report } = await drift("scope-removed");
    expect(code).toBe(1);
    const breaking = report.servers[0]!.findings.filter((f) => f.severity === "breaking");
    expect(breaking.map((f) => f.code)).toEqual(["scope-removed", "scope-removed"]);
    expect(breaking.every((f) => f.label === "forced re-auth risk")).toBe(true);
    expect(out).toContain("scope `docs:write` removed from scopes_supported  [forced re-auth risk]");
  });

  it("fails with exit 1, labelled forced re-auth risk, when the token endpoint moves", async () => {
    const { code, out, report } = await drift("token-endpoint-changed");
    expect(code).toBe(1);
    expect(report.servers[0]!.findings).toEqual([expect.objectContaining({ severity: "breaking", code: "token_endpoint-changed", label: "forced re-auth risk" })]);
    expect(out).toMatch(/token_endpoint changed: .*\/token -> .*\/oauth2\/v2\/token {2}\[forced re-auth risk\]/);
  });

  it("fails with exit 1 when PKCE S256 support is removed", async () => {
    const { code, report } = await drift("pkce-removed");
    expect(code).toBe(1);
    expect(codes(report, "breaking")).toEqual(["pkce-s256-removed"]);
  });
});

describe("probing", () => {
  it("records the fixture's OAuth metadata, PKCE and registration support, and sorted tools", async () => {
    const snap = await probeServer({ name: "fixture", url: fixture.url });
    expect(snap.auth_required).toBe(false);
    expect(snap.auth).toEqual({
      resource: fixture.url,
      authorization_servers: [fixture.base],
      resource_scopes_supported: ["docs:read", "docs:write", "offline_access"],
      issuer: fixture.base,
      authorization_endpoint: `${fixture.base}/authorize`,
      token_endpoint: `${fixture.base}/token`,
      registration_endpoint: `${fixture.base}/register`,
      scopes_supported: ["docs:read", "docs:write", "offline_access"],
      code_challenge_methods_supported: ["S256"],
      pkce_s256: true,
      dynamic_client_registration: true,
    });
    expect(snap.tools!.map((t) => t.name)).toEqual(["create_ticket", "get_page", "search_docs"]);
    expect(snap.tools![2]!.inputSchema.required).toEqual(["query"]);
  });

  it("records auth: null for a server with no OAuth metadata, and still lists its tools", async () => {
    fixture.setScenario("authless");
    const snap = await probeServer({ name: "fixture", url: fixture.url });
    expect(snap.auth).toBeNull();
    expect(snap.tools).toHaveLength(3);
  });

  it("does not ask for tools in auth-only mode", async () => {
    const snap = await probeServer({ name: "fixture", url: fixture.url, mode: "auth-only" });
    expect(snap.tools).toBeNull();
    expect(snap.auth?.issuer).toBe(fixture.base);
  });

  it("follows resource_metadata from a 401 challenge and records tools: null", async () => {
    const http = createServer((req, res) => {
      const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      if (req.url === "/meta/resource") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [`${base}/tenant/a`] }));
      if (req.url === "/.well-known/oauth-authorization-server/tenant/a") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ issuer: `${base}/tenant/a`, authorization_endpoint: `${base}/a/authorize`, token_endpoint: `${base}/a/token` }));
      if (req.url === "/mcp") return void res.writeHead(401, { "www-authenticate": `Bearer realm="x", resource_metadata="${base}/meta/resource"` }).end();
      res.writeHead(404).end();
    });
    await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    try {
      const snap = await probeServer({ name: "locked", url: `${base}/mcp` });
      expect(snap).toMatchObject({ auth_required: true, tools: null });
      expect(snap.auth).toMatchObject({ issuer: `${base}/tenant/a`, token_endpoint: `${base}/a/token`, registration_endpoint: null, pkce_s256: false, dynamic_client_registration: false, scopes_supported: null });
    } finally {
      await new Promise((ok) => http.close(ok));
    }
  });

  it("builds the RFC 9728 and RFC 8414 well-known URLs, path-scoped first", () => {
    expect(protectedResourceUrls("https://mcp.example.com/v1/mcp")).toEqual([
      "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp",
      "https://mcp.example.com/.well-known/oauth-protected-resource",
    ]);
    expect(protectedResourceUrls("https://mcp.example.com/")).toEqual(["https://mcp.example.com/.well-known/oauth-protected-resource"]);
    expect(authorizationServerUrls("https://auth.example.com/tenant")).toEqual([
      "https://auth.example.com/.well-known/oauth-authorization-server/tenant",
      "https://auth.example.com/.well-known/openid-configuration/tenant",
      "https://auth.example.com/tenant/.well-known/openid-configuration",
    ]);
    expect(resourceMetadataFromChallenge('Bearer realm="OAuth", resource_metadata="https://x.example/rm", scope="read"')).toBe("https://x.example/rm");
    expect(resourceMetadataFromChallenge("Bearer")).toBeNull();
  });
});

describe("snapshots", () => {
  it("are byte-identical across runs and independent of the order the server sends things in", async () => {
    await run("snapshot");
    const first = readFileSync(join(dir, "snapshots/fixture.json"), "utf8");
    await run("snapshot");
    expect(readFileSync(join(dir, "snapshots/fixture.json"), "utf8")).toBe(first);
    expect(first).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    const a = { type: "object", required: ["b", "a"], properties: { b: { type: ["null", "string"] }, a: { enum: ["y", "x"] } } };
    const b = { properties: { a: { enum: ["x", "y"] }, b: { type: ["string", "null"] } }, required: ["a", "b"], type: "object" };
    expect(stableJson(a)).toBe(stableJson(b));
  });
});

describe("diff rules", () => {
  const snap = (inputSchema: Record<string, unknown>): Snapshot => ({
    snapshotVersion: 1, server: "s", url: "https://s.example/mcp", auth_required: false, auth: null,
    tools: [{ name: "t", description: "d", inputSchema }],
  });
  const one = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    diffSnapshots(snap({ type: "object", properties: { p: before } }), snap({ type: "object", properties: { p: after } })).map((f) => `${f.severity}:${f.code}`);

  it("treats a narrowed type as breaking and a widened one as a warning", () => {
    expect(one({ type: ["string", "null"] }, { type: "string" })).toEqual(["breaking:type-narrowed"]);
    expect(one({ type: "number" }, { type: "integer" })).toEqual(["breaking:type-narrowed"]);
    expect(one({ type: "string" }, { type: ["string", "null"] })).toEqual(["warning:type-widened"]);
    expect(one({ type: "integer" }, { type: "number" })).toEqual(["warning:type-widened"]);
  });

  it("treats a removed enum value as breaking and an added one as a warning", () => {
    expect(one({ enum: ["a", "b"] }, { enum: ["a"] })).toEqual(["breaking:enum-narrowed"]);
    expect(one({ enum: ["a"] }, { enum: ["a", "b"] })).toEqual(["warning:enum-widened"]);
  });

  it("finds changes inside nested objects and array items", () => {
    const before = snap({ type: "object", properties: { filter: { type: "object", properties: { tags: { type: "array", items: { type: "string" } } } } } });
    const after = snap({ type: "object", properties: { filter: { type: "object", required: ["owner"], properties: { owner: { type: "string" }, tags: { type: "array", items: { type: "integer" } } } } } });
    expect(diffSnapshots(before, after).map((f) => f.message)).toEqual(["new required parameter `filter.owner`", "parameter `filter.tags[]` type changed: string -> integer"]);
  });

  it("treats an existing parameter that becomes required, or is removed, as breaking", () => {
    const before = snap({ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } });
    const after = snap({ type: "object", properties: { a: { type: "string" } }, required: ["a"] });
    expect(diffSnapshots(before, after).map((f) => `${f.severity}:${f.code}`)).toEqual(["breaking:param-now-required", "breaking:param-removed"]);
  });

  it("reports a change it cannot classify as a warning, never as nothing", () => {
    expect(one({ type: "string", description: "old" }, { type: "string", description: "new" })).toEqual(["warning:param-changed"]);
    expect(one({ anyOf: [{ type: "string" }] }, { anyOf: [{ type: "number" }] })).toEqual(["warning:param-changed"]);
  });

  it("treats a server that starts asking for a token as breaking", () => {
    const before = snap({ type: "object" });
    expect(diffSnapshots(before, { ...before, auth_required: true, tools: null }).map((f) => f.code)).toEqual(["auth-now-required"]);
  });
});

describe("the CLI", () => {
  it("runs the configured fixture entry offline and plays a scenario with --scenario", async () => {
    await fixture.close();
    const free = await startFixture();
    const port = free.port;
    await free.close();
    writeFileSync(join(dir, "mcp-drift.config.json"), JSON.stringify({ servers: [{ name: "local-fixture", fixture: { port } }, { name: "remote", url: "https://unused.invalid/mcp" }] }));
    expect((await run("snapshot", "--offline")).code).toBe(0);
    expect((await run("check", "--offline")).code).toBe(0);
    const drifted = await run("check", "--offline", "--scenario", "tool-removed");
    expect(drifted.code).toBe(1);
    expect(drifted.out).not.toContain("remote");
  });

  it("exits 2, not 1, when a server cannot be reached or has no snapshot", async () => {
    const missing = await run("check");
    expect(missing.code).toBe(2);
    expect(missing.out).toContain("no snapshot at snapshots/fixture.json");
    await run("snapshot");
    await fixture.close();
    const down = await run("check", "--json");
    expect(down.code).toBe(2);
    expect((JSON.parse(down.out) as CheckReport).servers[0]).toMatchObject({ status: "error", findings: [] });
  });

  it("rejects a bad config and unknown options with exit 2", async () => {
    expect((await run("check", "--nope")).code).toBe(2);
    expect((await run("deploy")).code).toBe(2);
    expect(() => parseConfig({ servers: [{ name: "../x", url: "https://a.example" }] })).toThrow(/names the snapshot file/);
    expect(() => parseConfig({ servers: [{ name: "a" }] })).toThrow(/needs a url/);
    expect(() => parseConfig({ servers: [{ name: "a", url: "ftp://a.example" }] })).toThrow(/http or https/);
  });

  it("fills header values from the environment and refuses a missing variable", () => {
    expect(expandEnv("Bearer ${TOKEN}", { TOKEN: "abc" })).toBe("Bearer abc");
    expect(() => expandEnv("Bearer ${TOKEN}", {})).toThrow(/TOKEN is not set/);
  });
});
