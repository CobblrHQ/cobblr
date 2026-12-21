// Who may speak a bridge's wire (register, poll, respond, blobs).
//
// These doors hand out queued jobs (which carry the credentials of the service
// being called) and accept answers the workspace then believes, so they belong
// to the bridge's own key and to no person's session or ordinary token. A
// caller is a bridge when:
//   - its token carries the devices:edge scope (what a pairing code and the
//     server bridge issue), held by an owner or admin of the workspace; or
//   - (deprecated, still accepted) it is an unrestricted API token held by an
//     owner or admin: the hand-made key older installs were told to create.
// A key other than the one the channel last registered with is still answered
// (a bridge set up again, a second machine on the same name), and said in the
// log: both keys are an owner's or admin's, and refusing would cut a running
// workshop off its machines.

import { meta } from "../db/meta.js";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";

export interface BridgeCaller {
  channelKey: string;
  role: string;
  session: { auth_method?: string; api_token_id: string | null; token_scopes: string[] | null } | undefined;
}
export interface BridgeRefusal {
  status: number;
  code: string;
  message: string;
}

const warned = new Set<string>();

export async function bridgeCallerRefusal(c: BridgeCaller): Promise<BridgeRefusal | null> {
  const s = c.session;
  const tokenId = s?.api_token_id ?? null;
  const notBridge: BridgeRefusal = {
    status: 403,
    code: "bridge_only",
    message: "This is the bridge's own connection: it takes the key a bridge was set up with, not a person's sign-in.",
  };
  if (!s || s.auth_method !== "api_token" || !tokenId) return notBridge;
  if (!roleSatisfies(c.role as "owner", ["owner", "admin"])) return notBridge;
  const scoped = Array.isArray(s.token_scopes) && s.token_scopes.includes("devices:edge");
  if (!scoped) {
    // The older hand-made key: unrestricted, held by an owner or admin.
    if (s.token_scopes !== null) return notBridge;
    if (!warned.has(tokenId)) {
      warned.add(tokenId);
      console.warn(`[edge] bridge key ${tokenId} is an unrestricted API token: accepted for now, but pair the bridge again to give it a key that can only run a bridge`);
    }
  }
  const row = await meta.selectFrom("edge_bridges").select("token_id").where("channel_key", "=", c.channelKey).executeTakeFirst();
  if (row?.token_id && row.token_id !== tokenId && !warned.has(`${c.channelKey} ${tokenId}`)) {
    warned.add(`${c.channelKey} ${tokenId}`);
    console.warn(`[edge] channel ${c.channelKey}: key ${tokenId} is answering where key ${row.token_id} registered; two bridges may be sharing one name`);
  }
  return null;
}
