import { assertCompletePaper } from "@cobblr/platform-contract/paper-fields";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { labelsOf, logExport } from "./record-access.js";
import { hiddenFieldsFor, withoutHiddenFields } from "./field-scope-projection.js";
// The printed forms modules declare and the layout each workspace gave them
// (print-form.ts). The kernel never names a form: a module registers it.
import { PrintLayoutSchema, printHtml, resolvePrintForm, type PrintFormDecl, type PrintLayout } from "@cobblr/platform-contract/print-form";
import { meta } from "../db/meta.js";
import * as files from "./files.js";
import { resolveFieldDefsForKind } from "./field-defs.js";

const printViewer = new AsyncLocalStorage<ReadonlySet<string>>();

const forms = new Map<string, PrintFormDecl>();

export function registerPrintForm(decl: PrintFormDecl): void {
  forms.set(decl.id, decl);
}

export function allPrintForms(): PrintFormDecl[] {
  return [...forms.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function printFormById(id: string): PrintFormDecl | null {
  return forms.get(id) ?? null;
}

export async function printLayout(orgId: string, formId: string): Promise<PrintLayout | null> {
  const row = await meta.selectFrom("print_form_layouts").select("layout").where("org_id", "=", orgId).where("form_id", "=", formId).executeTakeFirst();
  if (!row) return null;
  const parsed = PrintLayoutSchema.safeParse(row.layout);
  return parsed.success ? parsed.data : null;
}

/** Saves a layout, or goes back to the standard form with null. Answers what
 *  was there before, for the way back. */
export async function savePrintLayout(orgId: string, userId: string | null, formId: string, layout: PrintLayout | null, expected?: PrintLayout | null): Promise<{ before: PrintLayout | null }> {
  return meta.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId}:print:${formId}`}, 0))`.execute(trx);
    const row = await trx.selectFrom("print_form_layouts").select("layout").where("org_id", "=", orgId).where("form_id", "=", formId).executeTakeFirst();
    const before = row ? PrintLayoutSchema.parse(row.layout) : null;
    if (expected !== undefined && !isDeepStrictEqual(before, expected)) throw new PrintFormRefusal("This layout changed since that action. Review it before undoing.");
    if (layout?.logo_file_id) await logoDataUri(orgId, layout.logo_file_id);
    if (layout === null) {
      await trx.deleteFrom("print_form_layouts").where("org_id", "=", orgId).where("form_id", "=", formId).execute();
    } else {
      const stored = JSON.stringify(layout);
      await trx
        .insertInto("print_form_layouts")
        .values({ org_id: orgId, form_id: formId, layout: stored, updated_by: userId })
        .onConflict((c) => c.columns(["org_id", "form_id"]).doUpdateSet({ layout: stored, updated_by: userId, updated_at: new Date() }))
        .execute();
    }
    return { before };
  });
}

/** The logo as the page embeds it. Only a small picture of this workspace's. */
export async function logoDataUri(orgId: string, fileId: string): Promise<string> {
  const file = await files.read(orgId, fileId, "original");
  if (!file || !["image/png", "image/jpeg"].includes(file.mimeType) || file.bytes.length > 1_000_000) {
    throw new PrintFormRefusal("Choose a PNG or JPEG logo smaller than 1 MB from this workspace.");
  }
  return `data:${file.mimeType};base64,${Buffer.from(file.bytes).toString("base64")}`;
}

export class PrintFormRefusal extends Error {}

/** The page for one record, with the stored layout or one being tried. */
export async function renderPrintForm(orgId: string, userId: string | null, decl: PrintFormDecl, recordId: string, draft?: PrintLayout | null, viewerRole?: string): Promise<string | null> {
  const hidden = userId ? await hiddenFieldsFor(orgId, userId, viewerRole ?? "guest") : new Set<string>();
  const data = await printViewer.run(hidden, () => decl.data(orgId, recordId, userId));
  if (!data) return null;
  const form = resolvePrintForm(decl, draft === undefined ? await printLayout(orgId, decl.id) : draft);
  const printed = {
    ...(form.title ? {} : { title: data.title }), number: data.number,
    blocks: Object.fromEntries(form.blocks.filter((b) => b.on && !["text", "signature", "table"].includes(b.kind)).map((b) => [b.id, data.blocks[b.id]])),
    rows: form.blocks.some((b) => b.on && b.kind === "table") ? data.rows.map((row) => Object.fromEntries(form.columns.filter((c) => c.on && Object.hasOwn(row, c.id)).map((c) => [c.id, row[c.id]]))) : [],
  };
  assertCompletePaper(printed, hidden);
  // A logo file deleted since the layout was saved leaves the form without it,
  // never unprintable.
  const logo = form.logo_file_id ? await logoDataUri(orgId, form.logo_file_id).catch((e) => { if (e instanceof PrintFormRefusal) return null; throw e; }) : null;
  const labels = (await labelsOf(orgId, [recordId])).get(recordId) ?? [];
  const html = printHtml(form, withoutHiddenFields(data, hidden) as typeof data, logo, labels);
  await logExport(orgId, [{ kind: decl.kind, id: recordId }], { how: "Print", detail: decl.label });
  return html;
}

export async function labelledFields({ orgId, kind, values, viewer }: { orgId: string; kind: string; values: Record<string, unknown> | null | undefined; viewer?: { userId: string; role: string } }): Promise<Array<{ label: string; value: string }>> {
  if (!values) return [];
  const hidden = viewer ? await hiddenFieldsFor(orgId, viewer.userId, viewer.role) : printViewer.getStore();
  values = withoutHiddenFields(values, hidden ?? new Set()) as Record<string, unknown>;
  const defs = await resolveFieldDefsForKind(orgId, kind);
  if (!defs.length) return [];
  const rows = await meta.selectFrom("native_field_overrides").select(["name", "display_label", "hidden", "overrides"]).where("org_id", "=", orgId).where("entity_kind", "=", kind).execute();
  const own = new Map(rows.map((r) => [r.name, r]));
  const out: Array<{ label: string; value: string }> = [];
  for (const d of [...defs].sort((a, b) => a.position - b.position)) {
    const mine = own.get(d.name);
    const v = values[d.name];
    // Ids and secrets never go on paper, and neither does what the workspace hid.
    if ((hidden?.has(d.name) ?? true) || mine?.hidden || mine?.overrides?.private === true || ["secret", "relation", "member", "json"].includes(d.type)) continue;
    if (v === null || v === undefined || v === "" || (typeof v === "object" && !Array.isArray(v))) continue;
    const value = Array.isArray(v) ? v.map(String).join(", ") : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v);
    if (value) out.push({ label: mine?.display_label || d.display_label, value: d.unit ? `${value} ${d.unit}` : value }); // count-unit-ok: a field's own measure symbol (mm, kg)
  }
  return out;
}
