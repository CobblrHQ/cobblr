// What every accounting action handler shares: the workspace's database, who
// asked, and a refusal answered in its own words.
import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { z } from "zod";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import type { Db } from "../db.js";
import { LedgerRefused } from "../ledger.js";
import type { Who } from "../service.js";

export type Args = Record<string, unknown>;
export function booksAction(handler: string, run: (db: Db, who: Who, args: Args, ctx: ActionInvokeContext) => Promise<Record<string, unknown>>): void {
  platform().actions.registerHandler(handler, async (ctx) => {
    try {
      const db = (await platform().tenants.getDb(ctx.orgId)) as Db;
      return { ok: true, ...(await run(db, { orgId: ctx.orgId, userId: ctx.userId }, (ctx.args ?? {}) as Args, ctx)) };
    } catch (e) {
      if (e instanceof LedgerRefused) return { ok: false, error: e.message, code: e.code };
      throw e;
    }
  });
}
export function readArgs<S extends z.ZodTypeAny>(schema: S, args: unknown): z.infer<S> {
  const r = schema.safeParse(args);
  if (!r.success) throw new LedgerRefused("invalid", invalidBodyMessage(r.error.issues), 400);
  return r.data as z.infer<S>;
}
export const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The arguments that were given, with an empty text left out. */
export const given = (a: Args, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== "").map((k) => [k, a[k]]));
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const idOf = (v: unknown): string => {
  const id = text(v);
  if (!id || !UUID.test(id)) throw new LedgerRefused("which_item", "Name the item by its id, from accounting:read-open-items.", 400);
  return id;
};
