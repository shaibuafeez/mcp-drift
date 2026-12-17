import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProbeError, type ProbeOptions } from "./auth.js";
import { normalizeTools } from "./normalize.js";
import type { ToolSnapshot } from "./types.js";
import { VERSION } from "./version.js";

/** Connects over Streamable HTTP, lists every page of tools, and returns them normalized and sorted by name. */
export async function probeTools(serverUrl: string, o: ProbeOptions = {}): Promise<ToolSnapshot[]> {
  const timeout = o.timeoutMs ?? 15_000;
  const client = new Client({ name: "mcp-drift", version: VERSION });
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
    requestInit: { headers: o.headers ?? {} },
    ...(o.fetch && { fetch: o.fetch }),
  });
  try {
    await client.connect(transport, { timeout });
    const tools: { name: string; description?: unknown; inputSchema?: unknown }[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      // A server that hands the same cursor back twice would loop for ever.
      if (cursor && seen.has(cursor)) throw new ProbeError(`${serverUrl} repeated a tools/list cursor`);
      if (cursor) seen.add(cursor);
    } while (cursor);
    return normalizeTools(tools);
  } catch (e) {
    if (e instanceof ProbeError) throw e;
    throw new ProbeError(`cannot list tools at ${serverUrl}: ${(e as Error).message}`);
  } finally {
    await client.close().catch(() => {});
  }
}
