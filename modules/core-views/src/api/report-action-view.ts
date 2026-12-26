import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { CoreViewsDB } from "../db.js";
import { findVisibleView } from "./view-lookup.js";

export async function theirView(ctx: { orgId: string; userId: string | null; args?: Record<string, unknown> }) {
  if (!ctx.userId) return { error: "This is done for a person: say it yourself, or press it on the view." };
  const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<CoreViewsDB>;
  const view = await findVisibleView(db, ctx.orgId, ctx.userId, String(ctx.args?.view ?? ""));
  return "error" in view ? view : { db, view, userId: ctx.userId };
}

