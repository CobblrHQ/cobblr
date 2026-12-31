// What every action of this module shares: its arguments, the workspace's
// database, and a refusal that comes back as the sentence a person would read.

import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { withoutHiddenFields } from "@cobblr/platform-contract/field-scope-projection";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import type { z } from "zod";
import type { Db } from "../db.js";
import { custodyHiddenFields, refuseCustodyWrite } from "../read-permission.js";
import { Refused } from "../refused.js";

export function readArgs<S extends z.ZodTypeAny>(schema: S, raw: Record<string, unknown>): z.output<S> {
  const r = schema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)));
  if (!r.success) throw new Refused("invalid", invalidBodyMessage(r.error.issues), 400);
  return r.data as z.output<S>;
}

export function receiptOf(ctx: ActionInvokeContext, args: Record<string, unknown>): string {
  const id = ctx.entity?.kind === "customer-material:receipt" ? ctx.entity.id : args.receipt_id;
  if (typeof id !== "string" || !id) throw new Refused("which_receipt", "Say which receipt.", 400);
  return id;
}

export function onAction(name: string, run: (ctx: ActionInvokeContext, db: Db, args: Record<string, unknown>) => Promise<Record<string, unknown> & { summary: string }>): void {
  platform().actions.registerHandler(`customer-material.${name}`, async (ctx) => {
    try {
      const hidden = await custodyHiddenFields(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields);
      // A wire with no args of its own carries the count on its event.
      const args = { ...(ctx.event?.trigger_type === "event" ? (ctx.event.payload ?? {}) : {}), ...((ctx.args ?? {}) as Record<string, unknown>) };
      refuseCustodyWrite(args, hidden);
      if (name === "invoice-service" && (hidden.has("unit_price") || hidden.has("price_basis"))) throw new Refused("field_not_readable", '"unit_price" is hidden from you, so it cannot be used to invoice.', 403);
      return withoutHiddenFields({ ok: true, ...(await run(ctx, (await platform().tenants.getDb(ctx.orgId)) as Db, args)) }, hidden, true);
    } catch (e) {
      if (e instanceof Refused) return { ok: false, error: e.message, code: e.code, ...(e.choices ? { choices: e.choices } : {}) };
      throw e;
    }
  });
}
