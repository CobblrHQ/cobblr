// What every estimates action shares: the record it runs on, the tenant's
// tables, and a refusal answered as { ok: false, error } instead of thrown.

import type { Kysely } from "kysely";
import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { EstimatesDB } from "../db.js";
import type { Who } from "../doors.js";
import { Refusal } from "../refusal.js";

type Run = (a: { db: Kysely<EstimatesDB>; who: Who; id: string; args: Record<string, unknown>; ctx: ActionInvokeContext }) => Promise<Record<string, unknown> & { summary: string }>;

export const parsed = <T>(r: { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } }): T => {
  if (r.success) return r.data;
  throw new Refusal("invalid", r.error.issues.map((i) => i.message).join(" "), 400);
};

/** `record` names the record the action runs on (requireActionEntity), or is null for one that runs on the workspace. */
export const answered = (record: ((ctx: ActionInvokeContext) => string) | null, run: Run) => async (ctx: ActionInvokeContext) => {
  const id = record ? record(ctx) : "";
  const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<EstimatesDB>;
  try {
    return { ok: true, ...(await run({ db, who: { orgId: ctx.orgId, userId: ctx.userId }, id, args: (ctx.args ?? {}) as Record<string, unknown>, ctx })) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.message, code: e.code, ...(e.module ? { module: e.module } : {}), ...(e.choices ? { choices: e.choices } : {}) };
    throw e;
  }
};
