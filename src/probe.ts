import { hasCredentials, probeAuth, type ProbeOptions } from "./auth.js";
import { probeTools } from "./tools.js";
import type { Snapshot } from "./types.js";

/** One server's current shape, in the form snapshots are stored in. Nothing in it depends on the time of the run. */
export async function probeServer(
  server: { name: string; url: string; mode?: "auto" | "auth-only" },
  o: ProbeOptions = {},
): Promise<Snapshot> {
  const { authRequired, auth } = await probeAuth(server.url, o);
  // A server that answers 401 can only be listed with a token. Without one, only its auth metadata is tracked.
  const listable = server.mode !== "auth-only" && (!authRequired || hasCredentials(o.headers));
  return {
    snapshotVersion: 1,
    server: server.name,
    url: server.url,
    auth_required: authRequired,
    auth,
    tools: listable ? await probeTools(server.url, o) : null,
  };
}
