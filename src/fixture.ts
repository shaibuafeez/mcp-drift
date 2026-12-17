import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Scenario } from "./types.js";
import { VERSION } from "./version.js";

/** The bearer token the fixture accepts in the `token-required` scenario. Not a secret: it only opens a local test server. */
export const FIXTURE_TOKEN = "fixture-token";

type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };

/** The tools the fixture serves. `baseline` is the committed shape; every other scenario is one upstream change. */
export function fixtureTools(scenario: Scenario): Tool[] {
  const search: Tool = {
    name: "search_docs",
    description: "Search the documentation.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for." },
        limit: { type: "integer", description: "Most results to return.", minimum: 1, maximum: 50 },
      },
      required: ["query"],
    },
  };
  const page: Tool = {
    name: "get_page",
    description: "Fetch one page by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  };
  const ticket: Tool = {
    name: "create_ticket",
    description: "Open a support ticket.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, priority: { type: "string", enum: ["low", "normal", "high"] } },
      required: ["title"],
    },
  };
  const props = search.inputSchema.properties as Record<string, unknown>;
  switch (scenario) {
    case "tool-removed":
      return [search, page];
    case "required-param-added":
      props.workspace = { type: "string", description: "Workspace to search in." };
      search.inputSchema.required = ["query", "workspace"];
      break;
    case "param-type-changed":
      props.limit = { type: "string", description: "Most results to return." };
      break;
    case "optional-param-added":
      props.language = { type: "string", description: "Two-letter language code." };
      break;
    case "tool-added":
      return [search, page, ticket, { name: "list_pages", description: "List every page.", inputSchema: { type: "object", properties: {} } }];
  }
  return [search, page, ticket];
}

/** RFC 9728 and RFC 8414 documents for the fixture, or null for the `authless` scenario. */
export function fixtureAuth(scenario: Scenario, base: string) {
  if (scenario === "authless") return null;
  const scopes =
    scenario === "scope-removed" ? ["docs:read", "offline_access"]
    : scenario === "scope-added" ? ["docs:read", "docs:write", "offline_access", "tickets:write"]
    : ["docs:read", "docs:write", "offline_access"];
  return {
    resource: {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: scopes,
      bearer_methods_supported: ["header"],
    },
    server: {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: scenario === "token-endpoint-changed" ? `${base}/oauth2/v2/token` : `${base}/token`,
      registration_endpoint: `${base}/register`,
      scopes_supported: scopes,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: scenario === "pkce-removed" ? ["plain"] : ["S256"],
    },
  };
}

export interface Fixture {
  /** The MCP endpoint, e.g. `http://127.0.0.1:8765/mcp`. */
  url: string;
  base: string;
  port: number;
  scenario: Scenario;
  setScenario(scenario: Scenario): void;
  close(): Promise<void>;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/**
 * A local server that looks like a third-party remote MCP connector: OAuth metadata on the well-known URLs and tools
 * over Streamable HTTP. It asks for no token, so every part can be probed offline. Bound to 127.0.0.1 only.
 */
export async function startFixture(o: { port?: number; scenario?: Scenario } = {}): Promise<Fixture> {
  let scenario: Scenario = o.scenario ?? "baseline";
  let base = "";

  const http = createServer(async (req, res) => {
    // No keep-alive: a client must not hold a socket to a fixture that is about to be stopped and restarted.
    res.setHeader("connection", "close");
    try {
      const path = new URL(req.url ?? "/", base).pathname;
      const auth = fixtureAuth(scenario, base);
      if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
        return auth ? json(res, 200, auth.resource) : json(res, 404, { error: "not_found" });
      }
      if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
        return auth ? json(res, 200, auth.server) : json(res, 404, { error: "not_found" });
      }
      if (path !== "/mcp") return json(res, 404, { error: "not_found" });
      if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        return json(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
      }
      if (scenario === "token-required" && req.headers.authorization !== `Bearer ${FIXTURE_TOKEN}`) {
        res.setHeader("www-authenticate", `Bearer realm="fixture", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
        return json(res, 401, { error: "invalid_token" });
      }
      // Stateless: one MCP server and transport per request, so a scenario change shows on the next request.
      const mcp = new Server({ name: "mcp-drift-fixture", version: VERSION }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: fixtureTools(scenario) }));
      mcp.setRequestHandler(CallToolRequestSchema, async (r) => ({ content: [{ type: "text", text: `fixture: ${r.params.name} is not implemented` }], isError: true }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, await readJson(req));
    } catch (e) {
      if (!res.headersSent) json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: (e as Error).message }, id: null });
      else res.end();
    }
  });

  await new Promise<void>((ok, fail) => {
    http.once("error", (e: NodeJS.ErrnoException) =>
      fail(new Error(e.code === "EADDRINUSE" ? `fixture port ${o.port} is already in use; set fixture.port in the config` : e.message)),
    );
    http.listen(o.port ?? 0, "127.0.0.1", ok);
  });
  const port = (http.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  return {
    url: `${base}/mcp`,
    base,
    port,
    get scenario() {
      return scenario;
    },
    setScenario(s) {
      scenario = s;
    },
    close: () =>
      new Promise<void>((ok) => {
        http.close(() => ok());
        http.closeAllConnections();
      }),
  };
}
