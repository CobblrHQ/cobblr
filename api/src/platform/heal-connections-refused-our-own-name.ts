// One-shot heal: a person's own AI connection tested with our name for the
// newest of a family ("claude-haiku-latest") was told its model does not exist
// and says "Model not available" for good (#10072). Each is tested again,
// once, with the model a real call sends. A workspace's own connections are
// healed by the AI module, which owns their table.
//
// DONE WHEN: no user_credentials row has a verification that says
// model_unavailable about one of our own "latest" names. /healthz reports the
// count (noteHealShim, through registerHealPass). When it reads 0 on prod,
// app, try and staging, delete this file and its boot call.
//
// BORN WITH: probeConnection (a save tests the connection with the model a call sends)

import { sql } from "kysely";
import { refusedOurOwnModelName } from "@cobblr/platform-contract/ai-models";
import { explain } from "./explain.js";
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import { meta } from "../db/meta.js";
import { env } from "../env.js";
import { probeConnection } from "./connection-probe.js";
import { storedUserCredentials, updateUserCredential } from "./user-credentials.js";

/** Test the wrongly refused connections of one workspace's members again. */
export async function healPersonalConnectionsRefusedOurOwnName(orgId: string, since: Date): Promise<number> {
  const rows = await meta
    .selectFrom("org_memberships as m")
    .innerJoin("user_credentials as c", "c.user_id", "m.user_id")
    .select(["c.id", "c.user_id", "c.provider_id", "c.verification"])
    .where("m.org_id", "=", orgId)
    .where("c.kind", "=", "ai-provider")
    .where("c.created_at", "<", since)
    .where(sql<boolean>`c.verification->>'reason' = 'model_unavailable'`)
    .execute();
  const wrong = rows.filter((r) => refusedOurOwnModelName(r.provider_id, r.verification));
  // AI switched off for the whole instance: nothing leaves the box.
  if (!wrong.length || !env.COBBLR_AI_ENABLED) return 0;
  for (const r of wrong) {
    const stored = await storedUserCredentials(r.user_id, r.id);
    if (!stored) continue;
    const verdict = await probeConnection(stored.provider_id, stored.kind, stored.credentials, r.user_id, null, r.id);
    // Not settled (no network, the provider is busy): the next round asks again.
    if (!verdict || verdict.state === "unverifiable") continue;
    await updateUserCredential(r.user_id, r.id, { verification: verdict });
    await explain({ orgId, userId: r.user_id, ref: { module: null, entityType: "credential", entityId: r.id },
      said: "The connection was checked again.",
      because: { rule: "The earlier check used an obsolete model alias; this check uses the model sent by a real request.", saw: { after: { state: verdict.state } } },
    }, { credential: { id: r.id, userId: r.user_id } });
  }
  return wrong.length;
}

/** Call from boot. A registered pass: the kernel's walk and budget. */
export function registerPersonalConnectionsRefusedOurOwnNameHeal(): void {
  registerHealPass({
    name: "connections.refused-our-own-model-name",
    since: "2026-12-23T23:00:00Z",
    shim: "api/src/platform/heal-connections-refused-our-own-name.ts",
    visit: ({ orgId, since }) => healPersonalConnectionsRefusedOurOwnName(orgId, since),
  });
}
