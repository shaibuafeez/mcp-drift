# mcp-drift

[![drift](https://github.com/shaibuafeez/mcp-drift/actions/workflows/drift.yml/badge.svg)](https://github.com/shaibuafeez/mcp-drift/actions/workflows/drift.yml)
![node](https://img.shields.io/badge/node-%E2%89%A520-339933)
![licence](https://img.shields.io/badge/licence-MIT-blue)

A drift check for third-party remote MCP servers. It snapshots each server's OAuth metadata and tool schemas, compares
every later run with the committed snapshot, and fails CI when upstream makes a breaking change.

![mcp-drift failing on a removed OAuth scope, then passing with a warning for a new tool](docs/demo.svg)

The first run above is the bundled fixture server playing one upstream change (a removed scope) next to five live
public servers that still match. The second is an additive change: reported, not failed.

## The problem

A remote MCP server is someone else's deployment behind a URL. It changes when they deploy, with no version number and
no notice. Your integration finds out in production:

- a tool is renamed, and every call to it fails;
- a parameter becomes required, and calls that worked yesterday are rejected;
- a scope is dropped or the token endpoint moves, and every connected customer is asked to sign in again.

`mcp-drift` finds out first. It runs on a schedule and before each release, and it names the exact field that moved.

## Quickstart

Requires Node 20 or later (developed and tested on Node 22).

```sh
git clone https://github.com/shaibuafeez/mcp-drift && cd mcp-drift
npm ci && npm run build

node dist/bin.js snapshot            # probe every server in the config, write snapshots/<server>.json
git add snapshots && git commit -m "snapshot"

node dist/bin.js check               # probe again, compare, exit 1 on a breaking change
node dist/bin.js check --json        # the same report as JSON
node dist/bin.js check --offline     # only the bundled fixture server, no network
```

See a failure without waiting for a real server to change. The fixture plays one upstream change at a time:

```sh
node dist/bin.js check --offline --scenario tool-removed
node dist/bin.js check --offline --scenario required-param-added
node dist/bin.js check --offline --scenario token-endpoint-changed
node dist/bin.js check --offline --scenario tool-added      # additive: warns, exits 0
```

## How it works

```mermaid
flowchart TB
  C["mcp-drift.config.json"] --> P["<b>probe each server</b><br/>OAuth metadata: RFC 9728, RFC 8414, OIDC<br/>tools/list over Streamable HTTP"]
  P --> N["<b>normalize</b><br/>sorted keys, sorted lists, no timestamps"]
  N -- "snapshot" --> S[("snapshots/*.json<br/>committed to git")]
  N -- "check" --> D{"diff against<br/>the snapshot"}
  S --> D
  D -- "same, or additive" --> OK["<b>exit 0</b><br/>warnings printed"]
  D -- "breaking" --> F["<b>exit 1</b><br/>field named"]
  P -. "unreachable" .-> E["<b>exit 2</b><br/>not a drift verdict"]

  classDef pass fill:#12261e,stroke:#3fb950,color:#e6edf3
  classDef fail fill:#2d1215,stroke:#f85149,color:#e6edf3
  classDef err fill:#2b2111,stroke:#d29922,color:#e6edf3
  class OK pass
  class F fail
  class E err
```

`snapshot` writes what the server looks like today. `check` probes it again and classifies every difference. The
committed snapshot is the only state: no database, no service, no clock.

## Config

`mcp-drift.config.json`:

```json
{
  "snapshotDir": "snapshots",
  "timeoutMs": 20000,
  "servers": [
    { "name": "local-fixture", "fixture": { "port": 8765, "scenario": "baseline" } },
    { "name": "deepwiki", "url": "https://mcp.deepwiki.com/mcp" },
    { "name": "cloudflare-docs", "url": "https://docs.mcp.cloudflare.com/mcp" },
    { "name": "context7", "url": "https://mcp.context7.com/mcp" },
    { "name": "linear", "url": "https://mcp.linear.app/mcp", "mode": "auth-only" },
    { "name": "sentry", "url": "https://mcp.sentry.dev/mcp", "mode": "auth-only" }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Names the snapshot file. |
| `url` | The server's Streamable HTTP endpoint. |
| `mode` | `auto` (default) lists tools when the server allows it. `auth-only` records OAuth metadata and never asks for tools. |
| `headers` | Extra request headers. `${NAME}` is filled from the environment, so a token never sits in the file or in a snapshot. |
| `fixture` | Runs the bundled local server for this entry. Used by `--offline` and by the tests. |
| `timeoutMs` | Per request. Default 15000. |
| `retries` | Extra attempts for a server that cannot be reached. Default 1. A server that answers is never asked twice. |

The five remote servers above answered without credentials on 17 December 2026, and their snapshots are committed in
`snapshots/`. Three serve tools to anyone. Linear and Sentry answer 401, so only their OAuth metadata is tracked.

To track the tools of a protected server, give it a token from the environment:

```json
{ "name": "linear", "url": "https://mcp.linear.app/mcp", "headers": { "Authorization": "Bearer ${LINEAR_MCP_TOKEN}" } }
```

The auth probe is still sent without the token, so the snapshot keeps recording what an anonymous client is told.

## What it records

**OAuth metadata.** One unauthenticated `initialize` request shows whether the server wants a token. Then:

1. Protected resource metadata (RFC 9728): the `resource_metadata` URL from the `WWW-Authenticate` challenge if there is
   one, then `/.well-known/oauth-protected-resource/<path>`, then `/.well-known/oauth-protected-resource`.
2. Authorization server metadata for the first issuer listed: `/.well-known/oauth-authorization-server` (RFC 8414), then
   OpenID Connect discovery. If the server publishes no resource metadata, its own origin is tried as the issuer.

Stored fields: `issuer`, `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `scopes_supported`,
`code_challenge_methods_supported`, plus two flags, `pkce_s256` and `dynamic_client_registration`. A server with no
OAuth metadata is stored as `"auth": null`.

**Tools.** It connects over Streamable HTTP with the official `@modelcontextprotocol/sdk` client, reads every page of
`tools/list`, and stores each tool's `name`, `description` and `inputSchema`.

**Determinism.** Object keys are sorted. Lists whose order means nothing (`required`, `enum`, a `type` list, scopes,
tools) are sorted. No timestamps, no request ids. Two runs against an unchanged server write the same bytes, so a
diff in `snapshots/` is always a real change.

## What fails the build

| Change | Result |
|---|---|
| Tool removed | **breaking**, exit 1 |
| New required parameter, or an existing parameter that becomes required | **breaking** |
| Parameter removed | **breaking** |
| Parameter type changed or narrowed (`string \| null` to `string`, `number` to `integer`) | **breaking** |
| Enum value removed, or a free value that becomes an enum | **breaking** |
| `issuer`, `authorization_endpoint` or `token_endpoint` changed | **breaking**, `forced re-auth risk` |
| Scope removed or renamed in `scopes_supported` | **breaking**, `forced re-auth risk` |
| OAuth metadata no longer published | **breaking**, `forced re-auth risk` |
| PKCE `S256` removed | **breaking** |
| Dynamic client registration removed | **breaking** |
| Server starts answering 401 without a token | **breaking** |
| New tool | warning, exit 0 |
| New optional parameter | warning |
| New scope | warning |
| Type or enum widened, parameter no longer required | warning |
| Description or other constraint changed | warning |

- **Nested changes are found and named by path:** `filter.owner`, `filter.tags[]`.
- **Optional values are read the way generators write them.** `anyOf: [{type: "string"}, {type: "null"}]` (Pydantic,
  Zod) is treated as the type list `string | null`.
- **Nothing is dropped.** A change the tool cannot classify (a reworded description, a new `pattern`, a complex
  `anyOf`) is printed as a warning.

Exit codes: `0` no breaking change, `1` at least one breaking change, `2` a server could not be probed, a snapshot is
missing, or the config is wrong. An unreachable server is its own failure, never reported as drift.

`--json` prints the same report for a bot or a dashboard:

```json
{
  "exitCode": 1,
  "breaking": 1,
  "warnings": 0,
  "errors": 0,
  "servers": [
    {
      "name": "local-fixture",
      "url": "http://127.0.0.1:8765/mcp",
      "status": "breaking",
      "findings": [
        {
          "severity": "breaking",
          "code": "required-param-added",
          "subject": "tool search_docs",
          "message": "new required parameter `workspace`"
        }
      ]
    }
  ]
}
```

Every finding has a stable `code` (`tool-removed`, `scope-removed`, `token_endpoint-changed`, ...) to route on.

## Why a pin is not enough

Pinning fixes the things you install: an SDK version, a client library, a local server package. It stops a surprise
upgrade on your side.

A remote MCP server is not installed. No lockfile covers its tool list, its scopes or its token endpoint. A pin on
your side says nothing about a deploy on theirs.

A drift check covers that gap:

- It tells you **when** upstream moved, on the night it happened, with the exact field.
- It separates the changes that break callers from the ones that only add something.
- The committed snapshot is the pin for the remote side. Moving it is a reviewed commit: run `snapshot`, read the diff,
  merge. The history of `snapshots/` is the history of every upstream change you accepted.

Use both. Pin what you install, and snapshot what you call.

## Run it on every release

`.github/workflows/drift.yml` does three things:

- **On every push and pull request:** typecheck, tests, build, and `check --offline` against the fixture. No network.
- **Nightly and on demand** (`schedule`, `workflow_dispatch`): `check` against the live servers.
- **Before a release:** add the same step to your release job, so a release never ships against a server that changed
  since the last snapshot.

```yaml
- run: npm ci && npm run build
- run: node dist/bin.js check
```

On GitHub Actions the findings also go where people look first, with no extra flags:

- **One annotation per finding** on the run page (`error` for breaking, `warning` for additive).
- **A job summary** with a table of servers and a table of changes.

When the nightly job fails with exit 1, fix the integration, run `snapshot`, and commit the new files. When it passes
with warnings, run `snapshot` and commit to accept them.

## Library

```ts
import { readFile } from "node:fs/promises";
import { probeServer, diffSnapshots } from "mcp-drift";

const before = JSON.parse(await readFile("snapshots/deepwiki.json", "utf8"));
const after = await probeServer({ name: "deepwiki", url: "https://mcp.deepwiki.com/mcp" });
const findings = diffSnapshots(before, after); // [{ severity, code, subject, message, label? }]
```

`diffSnapshots` is pure: no network, no clock. `formatReport`, `formatMarkdown` and `formatAnnotations` render a
report. `startFixture({ scenario })` starts the test server.

## Tests

```sh
npm test            # 32 tests, all against local servers, no network
npm run typecheck
npm run build
```

| Area | What is proven |
|---|---|
| Clean match | A server that matches its snapshot passes with exit 0 and no findings. |
| Breaking tools | Removed tool, new required parameter, changed type: exit 1. |
| Additive | New tool, new optional parameter, new scope: warning, exit 0. |
| Auth | Removed scope and moved token endpoint: exit 1, labelled `forced re-auth risk`. PKCE `S256` removed: exit 1. |
| Probing | RFC 9728 and RFC 8414 URL order, a 401 challenge's `resource_metadata`, `auth: null`, tools behind a token. |
| Determinism | Two snapshots are byte-identical; key and list order from the server does not matter. |
| Diff rules | Narrowed and widened types, enums, nested objects, array items, `anyOf` optionals. |
| CLI | Exit 2 for an unreachable server or missing snapshot, one retry, GitHub annotations and summary, env tokens. |

The fixture (`src/fixture.ts`) is a real MCP server built on `@modelcontextprotocol/sdk`. It serves the RFC 9728 and
RFC 8414 documents and three tools over Streamable HTTP, and it can play eleven upstream changes: `tool-removed`,
`required-param-added`, `param-type-changed`, `tool-added`, `optional-param-added`, `scope-removed`, `scope-added`,
`token-endpoint-changed`, `pkce-removed`, `authless`, `token-required`.

## Limits

- **Tools behind OAuth need a token you supply.** Token-protected listing is tested against the fixture, not against a
  real provider. The tool does not run an OAuth flow.
- **Only the first authorization server is read** when a resource lists several.
- **Schema rules cover `type`, `enum`, `required`, `properties`, `items`, and `anyOf` / `oneOf` of plain types.**
  Other keywords (`$ref`, `pattern`, bounds, complex `anyOf`) are compared as a whole and reported as a warning, so a
  breaking change written with them will not fail the build.
- **A scope list is what the server advertises**, not what a given token holds.
- **Streamable HTTP only.** No stdio and no legacy SSE transport.
- **Not published to npm.** Run it from a clone.

## Licence

MIT.
