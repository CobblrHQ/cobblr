// One-shot heal: an AI added while another was connected arrived switched off,
// also when that other one had been refused by its provider. So a workspace
// whose first key was wrong kept asking the wrong one, with the right one in
// and off (#10072). Where the only AI switched on was refused by its provider
// and exactly one other passed its test, that one is turned on.
//
// Runs after heal-connections-refused-our-own-name, which re-tests the ones
// that were refused only for a name of our own.
//
// DONE WHEN: no workspace has every core_ai_providers row that is on refused
// by its provider beside one verified row that is off, made before this fix.
// /healthz reports the count (noteHealShim, through registerHealPass). When it
// reads 0 on prod, app, try and staging, delete this file and its boot call.
//
// BORN WITH: the create in api/providers.ts (a new one that passes takes over)

import type { Kysely } from "kysely";
import { isWorkingVerification, refusedByItsProvider, verificationFrom } from "@cobblr/platform-contract/connection-verification";
import { explainRepair, registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { CoreAiDB } from "./db.js";

export async function healAWorkingAiThatArrivedOff(db: Kysely<CoreAiDB>, since: Date, orgId?: string): Promise<number> {
  const rows = await db.selectFrom("core_ai_providers").select(["id", "enabled", "verification", "updated_at"]).execute();
  const on = rows.filter((r) => r.enabled);
  if (!on.length || !on.every((r) => refusedByItsProvider(verificationFrom(r.verification)))) return 0;
  const usable = rows.filter((r) => !r.enabled && isWorkingVerification(verificationFrom(r.verification)));
  const only = usable.length === 1 ? usable[0] : undefined;
  if (!only) return 0;
  // Switched by a person since this build arrived: that is their choice.
  const healed = await db
    .updateTable("core_ai_providers")
    .set({ enabled: true, updated_at: new Date() })
    .where("id", "=", only.id)
    .where("enabled", "=", false)
    .where("updated_at", "<", since)
    .returning("id")
    .execute();
  for (const row of healed) await explainRepair(orgId, "core-ai:provider", row.id, "Every enabled provider was refused and exactly one verified provider was off, so that working provider was enabled.", { enabled: false }, { enabled: true });
  return healed.length;
}

export function registerAWorkingAiThatArrivedOffHeal(): void {
  registerHealPass({
    name: "core-ai.heal-a-working-ai-that-arrived-off",
    shim: "modules/core-ai/src/heal-a-working-ai-that-arrived-off.ts",
    module: "core-ai",
    since: "2026-12-24T03:00:00Z",
    visit: ({ db, orgId, since }) => healAWorkingAiThatArrivedOff(db as Kysely<CoreAiDB>, since, orgId),
  });
}
