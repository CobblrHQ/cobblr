// Change a machine connection's name, address or port (digifab:update-connection):
// the handler its manifest entry names. Wired in ./index.ts.
// The same change the app's Edit makes, for a bridge machine that stores no
// secret. A connection that does is sent to the app, where the password is
// typed again for the new address.
import { platform } from "@cobblr/platform-contract";
import { readEdgeConfig } from "../bridge-identity.js";
import { changeFarmConnection, type ChangeDeps } from "../farm-connect.js";
import { saveConnectionEdge } from "./connections.js";

export function changeDeps(orgId: string): ChangeDeps {
  const store = () => platform().devices.connections();
  return {
    find: async (ref) => {
      const row = await store().getInternal(orgId, ref);
      if (!row) return null;
      const pub = await store().get(orgId, row.id);
      return { id: row.id, label: pub?.label ?? ref, type: row.type, edge: row.type === "edge_adapter" ? await readEdgeConfig(orgId, row.id) : {} };
    },
    labels: async () => (await store().list(orgId)).map((c) => ({ id: c.id, label: c.label })),
    save: (id, patch) => saveConnectionEdge(orgId, id, patch),
  };
}

export function registerUpdateConnectionAction(): void {
  // UNJUDGED-SAVE: it sets only the fields the caller names (name, address, port) and hands back the old ones for Undo; there is no form of the whole record to be stale against.
  platform().actions.registerHandler("digifab.update-connection", async (ctx) => {
    return changeFarmConnection(changeDeps(ctx.orgId), ctx.args ?? {});
  });
  // UNDO: the name, address and port it had, written back by the same action.
  platform().actions.registerUndo("digifab.update-connection", (result) => {
    const d = result as { ok?: unknown; data?: { changed?: unknown; connection?: unknown; was?: { label?: string; host?: string; port?: string } } } | null;
    if (d?.ok !== true || d.data?.changed !== true || typeof d.data.connection !== "string" || !d.data.was) return null;
    const w = d.data.was;
    return { action_id: "digifab:update-connection", args: { connection: d.data.connection, label: w.label ?? "", ...(w.host ? { host: w.host } : {}), ...(w.port ? { port: w.port } : {}) } };
  });
}
