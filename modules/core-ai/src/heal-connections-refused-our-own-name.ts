// One-shot heal: a connection's test sent the provider our own name for the
// newest of a family ("claude-haiku-latest"), so every Claude and OpenAI key
// added without a model was told its model does not exist and wears "Model not
// available" for good (#10072). Each such connection is tested again, once,
// with the model a real call sends.
//
// DONE WHEN: no workspace has a core_ai_providers row whose verification says
// model_unavailable about one of our own "latest" names. /healthz reports the
// count (noteHealShim, through registerHealPass). When it reads 0 on prod,
// app, try and staging, delete this file and its boot call.
//
// BORN WITH: probeForSave (a save tests the connection with the model a call sends)

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { refusedOurOwnModelName } from "@cobblr/platform-contract/ai-models";
import { verificationFrom } from "@cobblr/platform-contract/connection-verification";
import { explainRepair, registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { CoreAiDB } from "./db.js";
import { probeForSave } from "./api/probe.js";

/** Test one workspace's wrongly refused connections again; answers how many. */
export async function healConnectionsRefusedOurOwnName(orgId: string, db: Kysely<CoreAiDB>, since: Date): Promise<number> {
  const rows = await db
    .selectFrom("core_ai_providers")
    .select(["id", "provider_id", "credentials_enc", "verification"])
    .where("created_at", "<", since)
    .where(sql<boolean>`verification->>'reason' = 'model_unavailable'`)
    .execute();
  const wrong = rows.filter((r) => refusedOurOwnModelName(r.provider_id, r.verification));
  if (!wrong.length) return 0;
  // AI switched off here or on the whole instance: nothing leaves the box.
  if (!(await platform().ai.chainFor(orgId, null, "chat", { limit: 1 })).steps.length) return 0;
  for (const r of wrong) {
    const credentials = await platform().integrations.decryptCredentials(orgId, r.credentials_enc);
    const verdict = await probeForSave(r.provider_id, credentials, orgId, "workspace");
    // Not settled (no network, the provider is busy): the next round asks again.
    if (verdict.state === "unverifiable") continue;
    const repairWrite1 = await db
      .updateTable("core_ai_providers")
      .set({ verification: sql`${JSON.stringify(verdict)}::jsonb` as never })
      .where("id", "=", r.id)
      // A person may have pressed Test meanwhile: theirs is newer.
      .where(sql<boolean>`verification->>'at' = ${verificationFrom(r.verification)?.at ?? ""}`)
      .execute();
    await explainRepair(orgId, "core-ai:provider", r.id, "The saved connection was refused because of our old validation rule, so it can be verified again.", { state: verificationFrom(r.verification)?.state ?? null }, { state: verdict.state }, repairWrite1);
  }
  return wrong.length;
}

export function registerConnectionsRefusedOurOwnNameHeal(): void {
  registerHealPass({
    name: "core-ai.heal-connections-refused-our-own-name",
    shim: "modules/core-ai/src/heal-connections-refused-our-own-name.ts",
    module: "core-ai",
    since: "2026-12-23T23:00:00Z",
    visit: ({ orgId, db, since }) => healConnectionsRefusedOurOwnName(orgId, db as Kysely<CoreAiDB>, since),
  });
}
