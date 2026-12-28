// How every workforce action is registered: the tenant's database, the actor,
// and the shared body the route calls too.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { WorkforceDB } from "../db.js";
import type { Actor, Outcome } from "./shared.js";

type Body = (db: Kysely<WorkforceDB>, orgId: string, args: Record<string, unknown>, actor: Actor) => Promise<Outcome<unknown>>;

export function registerOperation(handler: string, run: Body): void {
  platform().actions.registerHandler(handler, async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<WorkforceDB>;
    const out = await run(db, ctx.orgId, (ctx.args ?? {}) as Record<string, unknown>, { userId: ctx.userId ?? null, admin: false });
    return out.ok ? { ok: true, data: out.data, summary: out.summary } : { ok: false, error: out.error };
  });
}
