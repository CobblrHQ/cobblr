// Unlinking a server: Cobblr forgets it and frees the claim, so the same
// server can be linked to a workspace again. Discord is not touched; the
// channels stay exactly as they are.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { CoreIntegrationsDB } from "../db.js";
import type { ServerRow } from "./servers.js";

export async function unlinkServer(db: Kysely<CoreIntegrationsDB>, orgId: string, server: ServerRow): Promise<void> {
  await platform().activity.transaction(orgId, db, async (trx, log) => {
    await trx.deleteFrom("core_integrations_discord_servers").where("id", "=", server.id).execute();
    await log({ orgId, userId: null, action: "discord-server_unlinked", ref: { module: "core-integrations", entityType: "discord-server", entityId: server.id }, diff: { server: server.name } });
  });
  const meta = platform().db.meta as unknown as { deleteFrom: (t: string) => { where: (c: string, op: string, v: unknown) => { where: (c: string, op: string, v: unknown) => { execute: () => Promise<unknown> } } } };
  await meta.deleteFrom("discord_linked_servers").where("guild_id", "=", server.guild_id).where("org_id", "=", orgId).execute();
}
