# mcp-drift

A drift check for third-party remote MCP servers. It snapshots each server's OAuth metadata and tool schemas, compares
every later run with the committed snapshot, and fails CI when upstream makes a breaking change.

```
$ mcp-drift check
local-fixture    BREAKING  2 breaking changes
  BREAKING  auth: scope `docs:write` removed from scopes_supported  [forced re-auth risk]
  BREAKING  auth: scope `docs:write` removed from resource_scopes_supported  [forced re-auth risk]
deepwiki         ok
cloudflare-docs  ok
context7         ok
linear           ok
sentry           ok

FAIL  2 breaking changes. Fix the integration, then run `mcp-drift snapshot` and commit.
$ echo $?
1
```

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

See what a failure looks like without waiting for a real server to change. The fixture can play one upstream change
at a time:

```sh
node dist/bin.js check --offline --scenario tool-removed
node dist/bin.js check --offline --scenario scope-removed
node dist/bin.js check --offline --scenario tool-added
```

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
| `headers` | Extra request headers. `${NAME}` is filled from the environment, so a token never sits in the file. |
| `fixture` | Runs the bundled local server for this entry. Used by `--offline` and by the tests. |

The five remote servers above answered without credentials on 17 December 2026, and their snapshots are committed in
`snapshots/`. Three serve tools to anyone. Linear and Sentry answer 401, so only their OAuth metadata is tracked.

## What it records

**OAuth metadata.** One unauthenticated `initialize` request shows whether the server wants a token. Then:

1. Protected resource metadata (RFC 9728): the `resource_metadata` URL from the `WWW-Authenticate` challenge if there is
   one, then `/.well-known/oauth-protected-resource/<path>`, then `/.well-known/oauth-protected-resource`.
2. Authorization server metadata for the first issuer listed: `/.well-known/oauth-authorization-server` (RFC 8414), then
   OpenID Connect discovery. If the server publishes no resource metadata, its own origin is tried as the issuer.

Stored fields: `issuer`, `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `scopes_supported`,
`code_challenge_methods_supported`, plus two flags, `pkce_s256` and `dynamic_client_registration`. A server with no
OAuth metadata is stored as `"auth": null`.

**Tools.** For servers that answer without a token, it connects over Streamable HTTP with the official
`@modelcontextprotocol/sdk` client, reads every page of `tools/list`, and stores each tool's `name`, `description` and
`inputSchema`.

**Determinism.** Object keys are sorted. Lists whose order means nothing (`required`, `enum`, a `type` list, scopes,
tools) are sorted. No timestamps, no request ids. Two runs against an unchanged server write the same bytes, so a
diff in `snapshots/` is always a real change.

## What fails the build

| Change | Result |
|---|---|
| Tool removed | breaking, exit 1 |
| New required parameter, or an existing parameter that becomes required | breaking |
| Parameter removed | breaking |
| Parameter type changed or narrowed (`["string","null"]` to `string`, `number` to `integer`) | breaking |
| Enum value removed, or a free value that becomes an enum | breaking |
| `issuer`, `authorization_endpoint` or `token_endpoint` changed | breaking, `forced re-auth risk` |
| Scope removed or renamed in `scopes_supported` | breaking, `forced re-auth risk` |
| OAuth metadata no longer published | breaking, `forced re-auth risk` |
| PKCE `S256` removed | breaking |
| Dynamic client registration removed | breaking |
| Server starts answering 401 without a token | breaking |
| New tool | warning, exit 0 |
| New optional parameter | warning |
| New scope | warning |
| Type or enum widened, parameter no longer required | warning |
| Description or other constraint changed | warning |

A change the tool cannot classify (a reworded description, a new `pattern`, an `anyOf`) is printed as a warning. It is
never dropped.

Changes inside nested objects and array items are found too, and named by path: `filter.owner`, `filter.tags[]`.

An additive change passes with a warning:

```
$ mcp-drift check --offline --scenario tool-added
local-fixture  warning   1 additive or minor change
  warning   tool list_pages: new tool

PASS  no breaking changes. 1 warning: run `mcp-drift snapshot` and commit to accept.
$ echo $?
0
```

Exit codes: `0` no breaking change, `1` at least one breaking change, `2` a server could not be probed, a snapshot is
missing, or the config is wrong. An unreachable server is reported as its own failure, not as drift.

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

## Why a pin is not enough

Pinning fixes the things you install: an SDK version, a client library, a local server package. It stops a surprise
upgrade on your side.

A remote MCP server is not installed. It is someone else's deployment behind a URL, and it changes when they deploy.
No lockfile covers its tool list, its scopes or its token endpoint. The first sign of a change is usually a failed tool
call or a customer who is asked to sign in again.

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

`diffSnapshots` is pure: no network, no clock. `startFixture({ scenario })` starts the test server.

## Tests

```sh
npm test            # 25 tests, all against the local fixture, no network
npm run typecheck
npm run build
```

The fixture (`src/fixture.ts`) is a real MCP server built on `@modelcontextprotocol/sdk`. It serves the RFC 9728 and
RFC 8414 documents and three tools over Streamable HTTP, and it can play ten upstream changes: `tool-removed`,
`required-param-added`, `param-type-changed`, `tool-added`, `optional-param-added`, `scope-removed`, `scope-added`,
`token-endpoint-changed`, `pkce-removed`, `authless`.

## Limits

- **Tools behind OAuth are not listed.** For a server that answers 401, only the OAuth metadata is tracked. Passing a
  token through `headers` should make its tools listable; that path is not covered by the tests.
- **Only the first authorization server is read** when a resource lists several.
- **Schema rules cover `type`, `enum`, `required`, `properties` and `items`.** Other keywords (`anyOf`, `$ref`,
  `pattern`, bounds) are compared as a whole and reported as a warning, so a breaking change written with them will
  not fail the build.
- **A scope list is what the server advertises**, not what a given token holds.
- **Streamable HTTP only.** No stdio and no legacy SSE transport.
- **Not published to npm.** Run it from a clone.

## Licence

MIT.
