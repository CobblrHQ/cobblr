import { platform, readJsonArg, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { SalesDB } from "../db.js";
import { poDiffers } from "../customer-po.js";
import { prepareDocument } from "../documents.js";
import { ShortCountRefusal } from "../short-count.js";

export function registerPrepareDocumentAction(): void {
  platform().actions.registerHandler("sales.prepare-document", async ctx => {
    const record = requireActionEntity(ctx);
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<SalesDB>;
    try {
      const args = (ctx.args ?? {}) as Record<string, unknown>;
      const result = await prepareDocument(db, ctx.orgId, ctx.userId, record.id, { ...args, ...(args.price_breaks === undefined ? {} : { price_breaks: readJsonArg(args, "price_breaks") }), ...(args.short_lines === undefined ? {} : { short_lines: readJsonArg(args, "short_lines") }) });
      const workspace = await platform().orgs.get(ctx.orgId);
      const order = await db.selectFrom("sales_orders").select(["customer_id", "metadata", "notes", "source_name"]).where("id", "=", record.id).executeTakeFirst();
      const recipient = order?.customer_id ? await db.selectFrom("sales_customers").select("email").where("id", "=", order.customer_id).where("instance", "=", result.document.instance).executeTakeFirst() : null;
      const { logo, ...document } = result.document.snapshot;
      return { ok: true, version: result.document.revision, email_to: recipient?.email ?? null, number: result.document.number, document, logo_included: !!logo, reused: result.reused, po_differs: order ? poDiffers(result.document.snapshot, order) : null,
        download_url: workspace ? result.document.instance === "sales" ? `/api/v1/orgs/${workspace.slug}/modules/sales/orders/${record.id}/documents/${result.document.kind}/pdf` : `/api/v1/orgs/${workspace.slug}/instances/${encodeURIComponent(result.document.instance)}/items/${record.id}/documents/${result.document.kind}/pdf` : null };
    } catch (error) {
      if (error instanceof ShortCountRefusal) return { ok: false, code: error.code, error: error.message, details: error.details };
      return { ok: false, error: error instanceof Error ? error.message : "The document could not be prepared." };
    }
  });
}
