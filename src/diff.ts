import type { AuthSnapshot, Finding, Snapshot, ToolSnapshot } from "./types.js";

type Schema = Record<string, unknown>;
const REAUTH = "forced re-auth risk" as const;

const isSchema = (v: unknown): v is Schema => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const show = (v: unknown) => (v === null || v === undefined ? "none" : typeof v === "string" ? v : JSON.stringify(v));

/**
 * The types a schema names, in the order written. `anyOf` / `oneOf` of plain typed branches counts as a type list,
 * which is how Pydantic and Zod write an optional value: `anyOf: [{type: "string"}, {type: "null"}]`.
 * Null when the schema names no type this way.
 */
function typeNames(s: Schema): string[] | null {
  if (typeof s.type === "string") return [s.type];
  if (Array.isArray(s.type)) return s.type.filter((x): x is string => typeof x === "string");
  const branches = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (!branches || branches.length === 0) return null;
  const out: string[] = [];
  for (const b of branches) {
    // A branch with its own shape (properties, enum, items) is not a plain type; leave the whole schema unclassified.
    if (!isSchema(b) || typeof b.type !== "string" || "properties" in b || "enum" in b || "items" in b) return null;
    out.push(b.type);
  }
  return out;
}

/** `typeNames` as a set, with `number` taken to include `integer`. */
function typeSet(s: Schema): Set<string> | null {
  const t = typeNames(s);
  if (!t || t.length === 0) return null;
  const set = new Set(t);
  if (set.has("number")) set.add("integer");
  return set;
}

const typeLabel = (s: Schema) => {
  const t = [...new Set(typeNames(s) ?? [])].sort();
  return t.length === 1 ? t[0]! : t.join(" | ");
};

class ToolDiff {
  readonly findings: Finding[] = [];
  constructor(private readonly tool: string) {}

  add(severity: Finding["severity"], code: string, message: string) {
    this.findings.push({ severity, code, subject: `tool ${this.tool}`, message });
  }

  /** Compares one schema node (the tool's input, a parameter, or an array's items). `path` is "" for the input itself. */
  node(before: Schema, after: Schema, path: string) {
    const what = path ? `parameter \`${path}\`` : "input";

    const a = typeSet(before);
    const b = typeSet(after);
    if (a && b && !same([...a].sort(), [...b].sort())) {
      const widened = [...a].every((t) => b.has(t));
      const narrowed = [...b].every((t) => a.has(t));
      const change = `${typeLabel(before)} -> ${typeLabel(after)}`;
      if (widened) this.add("warning", "type-widened", `${what} type widened: ${change}`);
      else this.add("breaking", narrowed ? "type-narrowed" : "type-changed", `${what} type ${narrowed ? "narrowed" : "changed"}: ${change}`);
    }

    const ea = Array.isArray(before.enum) ? before.enum : null;
    const eb = Array.isArray(after.enum) ? after.enum : null;
    if (ea && eb) {
      const has = (list: unknown[], v: unknown) => list.some((x) => same(x, v));
      const gone = ea.filter((v) => !has(eb, v));
      const added = eb.filter((v) => !has(ea, v));
      if (gone.length) this.add("breaking", "enum-narrowed", `${what} no longer accepts ${gone.map(show).join(", ")}`);
      if (added.length) this.add("warning", "enum-widened", `${what} now also accepts ${added.map(show).join(", ")}`);
    } else if (!ea && eb) {
      this.add("breaking", "enum-narrowed", `${what} is now limited to ${eb.map(show).join(", ")}`);
    } else if (ea && !eb) {
      this.add("warning", "enum-widened", `${what} is no longer limited to a fixed list`);
    }

    const pa = isSchema(before.properties) ? before.properties : {};
    const pb = isSchema(after.properties) ? after.properties : {};
    const ra = new Set(Array.isArray(before.required) ? (before.required as unknown[]) : []);
    const rb = new Set(Array.isArray(after.required) ? (after.required as unknown[]) : []);
    const at = (name: string) => (path ? `${path}.${name}` : name);

    for (const name of Object.keys(pb)) {
      if (name in pa) continue;
      if (rb.has(name)) this.add("breaking", "required-param-added", `new required parameter \`${at(name)}\``);
      else this.add("warning", "optional-param-added", `new optional parameter \`${at(name)}\``);
    }
    for (const name of Object.keys(pa)) {
      if (!(name in pb)) {
        this.add("breaking", "param-removed", `parameter \`${at(name)}\` removed`);
        continue;
      }
      if (rb.has(name) && !ra.has(name)) this.add("breaking", "param-now-required", `parameter \`${at(name)}\` is now required`);
      if (ra.has(name) && !rb.has(name)) this.add("warning", "param-now-optional", `parameter \`${at(name)}\` is no longer required`);
      const x = pa[name];
      const y = pb[name];
      if (!isSchema(x) || !isSchema(y)) continue;
      const mark = this.findings.length;
      this.node(x, y, at(name));
      // Anything this tool does not classify (a description, a format, a bound, anyOf) is reported, never dropped.
      if (this.findings.length === mark && !same(x, y)) {
        this.add("warning", "param-changed", `parameter \`${at(name)}\` changed (description or constraints)`);
      }
    }

    if (isSchema(before.items) && isSchema(after.items)) this.node(before.items, after.items, `${path}[]`);
  }
}

function diffTool(before: ToolSnapshot, after: ToolSnapshot): Finding[] {
  const d = new ToolDiff(before.name);
  if (before.description !== after.description) d.add("warning", "description-changed", "description changed");
  d.node(before.inputSchema, after.inputSchema, "");
  if (d.findings.length === 0 && !same(before.inputSchema, after.inputSchema)) {
    d.add("warning", "schema-changed", "input schema changed (constraints not classified)");
  }
  return d.findings;
}

function diffTools(before: ToolSnapshot[] | null, after: ToolSnapshot[] | null): Finding[] {
  if (!before && !after) return [];
  if (before && !after) {
    return [{ severity: "breaking", code: "tools-unavailable", subject: "tools", message: "tools can no longer be listed without a token" }];
  }
  if (!before && after) {
    return [{ severity: "warning", code: "tools-available", subject: "tools", message: `tools can now be listed (${after.length}); run snapshot to start tracking them` }];
  }
  const out: Finding[] = [];
  const now = new Map(after!.map((t) => [t.name, t]));
  const then = new Set(before!.map((t) => t.name));
  for (const t of before!) {
    const n = now.get(t.name);
    if (!n) out.push({ severity: "breaking", code: "tool-removed", subject: `tool ${t.name}`, message: "tool removed" });
    else out.push(...diffTool(t, n));
  }
  for (const t of after!) {
    if (!then.has(t.name)) out.push({ severity: "warning", code: "tool-added", subject: `tool ${t.name}`, message: "new tool" });
  }
  return out;
}

function diffScopes(field: "scopes_supported" | "resource_scopes_supported", before: string[] | null, after: string[] | null): Finding[] {
  const out: Finding[] = [];
  const auth = (severity: Finding["severity"], code: string, message: string, label?: typeof REAUTH) =>
    out.push({ severity, code, subject: "auth", message, ...(label && { label }) });
  if (before && !after) auth("breaking", "scopes-unpublished", `${field} is no longer published (was ${before.join(" ") || "empty"})`, REAUTH);
  else if (!before && after) auth("warning", "scopes-published", `${field} is now published: ${after.join(" ") || "empty"}`);
  else if (before && after) {
    // A renamed scope shows up as one removal and one addition; the removal is what breaks a stored grant.
    for (const s of before) if (!after.includes(s)) auth("breaking", "scope-removed", `scope \`${s}\` removed from ${field}`, REAUTH);
    for (const s of after) if (!before.includes(s)) auth("warning", "scope-added", `scope \`${s}\` added to ${field}`);
  }
  return out;
}

function diffAuth(before: AuthSnapshot | null, after: AuthSnapshot | null): Finding[] {
  if (!before && !after) return [];
  if (before && !after) {
    return [{ severity: "breaking", code: "auth-removed", subject: "auth", message: "OAuth metadata is no longer published", label: REAUTH }];
  }
  if (!before && after) {
    return [{ severity: "warning", code: "auth-added", subject: "auth", message: `OAuth metadata is now published (issuer ${show(after.issuer)})` }];
  }
  const a = before!;
  const b = after!;
  const out: Finding[] = [];
  for (const field of ["issuer", "authorization_endpoint", "token_endpoint"] as const) {
    if (a[field] !== b[field]) {
      out.push({ severity: "breaking", code: `${field}-changed`, subject: "auth", message: `${field} changed: ${show(a[field])} -> ${show(b[field])}`, label: REAUTH });
    }
  }
  out.push(...diffScopes("scopes_supported", a.scopes_supported, b.scopes_supported));
  out.push(...diffScopes("resource_scopes_supported", a.resource_scopes_supported, b.resource_scopes_supported));
  if (a.pkce_s256 && !b.pkce_s256) {
    out.push({ severity: "breaking", code: "pkce-s256-removed", subject: "auth", message: `PKCE S256 is no longer supported (code_challenge_methods_supported: ${show(b.code_challenge_methods_supported)})` });
  } else if (!same(a.code_challenge_methods_supported, b.code_challenge_methods_supported)) {
    out.push({ severity: "warning", code: "pkce-methods-changed", subject: "auth", message: `code_challenge_methods_supported changed: ${show(a.code_challenge_methods_supported)} -> ${show(b.code_challenge_methods_supported)}` });
  }
  if (a.registration_endpoint && !b.registration_endpoint) {
    out.push({ severity: "breaking", code: "registration-removed", subject: "auth", message: "dynamic client registration removed (no registration_endpoint)" });
  } else if (a.registration_endpoint !== b.registration_endpoint) {
    out.push({ severity: "warning", code: "registration-changed", subject: "auth", message: `registration_endpoint changed: ${show(a.registration_endpoint)} -> ${show(b.registration_endpoint)}` });
  }
  if (a.resource !== b.resource) {
    out.push({ severity: "warning", code: "resource-changed", subject: "auth", message: `resource identifier changed: ${show(a.resource)} -> ${show(b.resource)}` });
  }
  if (!same(a.authorization_servers, b.authorization_servers)) {
    out.push({ severity: "warning", code: "authorization-servers-changed", subject: "auth", message: `authorization_servers changed: ${show(a.authorization_servers)} -> ${show(b.authorization_servers)}` });
  }
  return out;
}

/** Every difference between a committed snapshot and a live one, breaking changes first. Pure: no I/O, no clock. */
export function diffSnapshots(before: Snapshot, after: Snapshot): Finding[] {
  const out: Finding[] = [];
  if (!before.auth_required && after.auth_required) {
    out.push({ severity: "breaking", code: "auth-now-required", subject: "auth", message: "the server now answers 401 without a token" });
  } else if (before.auth_required && !after.auth_required) {
    out.push({ severity: "warning", code: "auth-no-longer-required", subject: "auth", message: "the server no longer asks for a token" });
  }
  out.push(...diffAuth(before.auth, after.auth));
  // A server that started asking for a token already has its finding; "tools unavailable" would say it twice.
  if (!(before.tools && !after.tools && after.auth_required && !before.auth_required)) out.push(...diffTools(before.tools, after.tools));
  return [...out.filter((f) => f.severity === "breaking"), ...out.filter((f) => f.severity === "warning")];
}
