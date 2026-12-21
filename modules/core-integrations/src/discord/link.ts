// Which workspace a Discord server belongs to. A server is linked to ONE
// workspace: the claim is one row keyed by the server's id, taken by an insert
// that loses when the row is there, so two workspaces authorizing the same
// server at once cannot both win. (The claim lives in the platform database,
// discord_linked_servers; the workspace's own picture of the server is in its
// tenant database.)

export interface ClaimStore {
  /** The workspace the server is linked to, or null. */
  owner(guildId: string): Promise<string | null>;
  /** Take the claim; false when somebody already has it. */
  claim(guildId: string, orgId: string, userId: string | null): Promise<boolean>;
}

export type ClaimResult = { ok: true; already: boolean } | { ok: false; code: "linked_elsewhere"; message: string };

export async function claimServer(store: ClaimStore, guildId: string, orgId: string, userId: string | null): Promise<ClaimResult> {
  if (await store.claim(guildId, orgId, userId)) return { ok: true, already: false };
  const owner = await store.owner(guildId);
  if (owner === orgId) return { ok: true, already: true };
  return { ok: false, code: "linked_elsewhere", message: "That Discord server is already linked to another workspace. A server can be linked to one workspace; ask its owner to unlink it first." };
}
