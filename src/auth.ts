import { sortedStrings } from "./normalize.js";
import type { AuthSnapshot } from "./types.js";
import { VERSION } from "./version.js";

export class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeError";
  }
}

export interface ProbeOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

async function getJson(url: string, o: ProbeOptions): Promise<Json | null> {
  try {
    const r = await (o.fetch ?? fetch)(url, {
      headers: { accept: "application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
    if (!r.ok) return null;
    const j: unknown = await r.json();
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Json) : null;
  } catch {
    // A well-known URL that is missing, slow or not JSON is the normal case for a server without OAuth.
    return null;
  }
}

/** The path of a URL with no trailing slash; "" for the root. */
const pathOf = (u: URL) => u.pathname.replace(/\/+$/, "");

/** `resource_metadata="..."` from a `WWW-Authenticate: Bearer` challenge (RFC 9728 section 5.1). */
export function resourceMetadataFromChallenge(header: string | null): string | null {
  const m = header ? /resource_metadata\s*=\s*(?:"([^"]*)"|([^\s,]+))/i.exec(header) : null;
  return m ? (m[1] ?? m[2] ?? null) : null;
}

/** Where RFC 9728 puts a resource's metadata: the path-scoped URL first, then the root one. */
export function protectedResourceUrls(serverUrl: string): string[] {
  const u = new URL(serverUrl);
  const root = `${u.origin}/.well-known/oauth-protected-resource`;
  return pathOf(u) ? [root + pathOf(u), root] : [root];
}

/** Where an issuer's metadata lives: RFC 8414, then the two OpenID Connect discovery forms. */
export function authorizationServerUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const p = pathOf(u);
  const urls = [`${u.origin}/.well-known/oauth-authorization-server${p}`, `${u.origin}/.well-known/openid-configuration${p}`];
  if (p) urls.push(`${u.origin}${p}/.well-known/openid-configuration`);
  return urls;
}

export const hasCredentials = (headers?: Record<string, string>) => Object.keys(headers ?? {}).some((k) => k.toLowerCase() === "authorization");

/** The configured headers minus `Authorization`: the challenge must show what a client with no token is told. */
const withoutCredentials = (headers?: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers ?? {}).filter(([k]) => k.toLowerCase() !== "authorization"));

/** One unauthenticated `initialize`, to learn whether the server wants a token and where it points for metadata. */
async function challenge(serverUrl: string, o: ProbeOptions): Promise<{ status: number; wwwAuthenticate: string | null }> {
  let r: Response;
  try {
    r = await (o.fetch ?? fetch)(serverUrl, {
      method: "POST",
      headers: { ...withoutCredentials(o.headers), "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-drift", version: VERSION } },
      }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new ProbeError(`cannot reach ${serverUrl}: ${cause?.code ?? cause?.message ?? (e as Error).message}`);
  }
  await r.body?.cancel().catch(() => {});
  if (r.status >= 500) throw new ProbeError(`${serverUrl} answered ${r.status}`);
  return { status: r.status, wwwAuthenticate: r.headers.get("www-authenticate") };
}

/**
 * Reads the OAuth metadata a client would discover for this server. `auth` is null when the server publishes none.
 * Discovery order: the challenge's `resource_metadata`, the RFC 9728 well-known URLs, then (for servers that predate
 * RFC 9728) authorization server metadata at the server's own origin.
 */
export async function probeAuth(serverUrl: string, o: ProbeOptions = {}): Promise<{ authRequired: boolean; auth: AuthSnapshot | null }> {
  const { status, wwwAuthenticate } = await challenge(serverUrl, o);
  const authRequired = status === 401;

  const hinted = resourceMetadataFromChallenge(wwwAuthenticate);
  let resource: Json | null = null;
  for (const url of [...new Set([...(hinted ? [hinted] : []), ...protectedResourceUrls(serverUrl)])]) {
    const j = await getJson(url, o);
    if (j && (str(j.resource) || Array.isArray(j.authorization_servers))) {
      resource = j;
      break;
    }
  }

  const servers = sortedStrings(resource?.authorization_servers) ?? [];
  // RFC 9728 lets a resource name several issuers. The first one listed is the one a client tries first.
  const first = Array.isArray(resource?.authorization_servers) ? str(resource.authorization_servers[0]) : null;
  let as: Json | null = null;
  for (const url of authorizationServerUrls(first ?? new URL(serverUrl).origin)) {
    const j = await getJson(url, o);
    if (j && (str(j.authorization_endpoint) || str(j.token_endpoint))) {
      as = j;
      break;
    }
  }

  if (!resource && !as) return { authRequired, auth: null };
  const methods = sortedStrings(as?.code_challenge_methods_supported);
  const registration = str(as?.registration_endpoint);
  return {
    authRequired,
    auth: {
      resource: str(resource?.resource),
      authorization_servers: servers,
      resource_scopes_supported: sortedStrings(resource?.scopes_supported),
      issuer: str(as?.issuer),
      authorization_endpoint: str(as?.authorization_endpoint),
      token_endpoint: str(as?.token_endpoint),
      registration_endpoint: registration,
      scopes_supported: sortedStrings(as?.scopes_supported),
      code_challenge_methods_supported: methods,
      pkce_s256: methods?.includes("S256") ?? false,
      dynamic_client_registration: registration !== null,
    },
  };
}
