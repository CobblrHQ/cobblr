// A printed form a shop can lay out: which blocks, in what order, which table
// columns, its logo and its wording. A module declares the form and says what a
// record puts in it; the workspace stores only what differs. No stored layout
// is the standard form.
import { z } from "zod";
import type { RecordLabel } from "./record-access.js";

export interface PrintBlockDecl {
  id: string;
  label: string;
  kind: "letterhead" | "fields" | "table" | "totals" | "text" | "signature";
  /** Cannot be taken off the form (an invoice keeps its totals). */
  locked?: boolean;
  /** Off until the shop switches it on. */
  optional?: boolean;
  /** A text or signature block's standard wording. */
  text?: string;
}

export interface PrintColumnDecl {
  id: string;
  label: string;
  locked?: boolean;
  optional?: boolean;
  align?: "right";
}

export interface PrintFormData {
  title: string;
  number: string;
  /** Lines for the letterhead, fields and totals blocks, by block id. */
  blocks: Record<string, string[]>;
  rows: Array<Record<string, string>>;
}

export interface PrintFormDecl {
  /** `<module>:<form>` */
  id: string;
  module: string;
  label: string;
  /** The kind of record a form is printed for; reading it is what printing needs. */
  kind: string;
  blocks: PrintBlockDecl[];
  columns: PrintColumnDecl[];
  /** Recent records to preview with. */
  records(orgId: string, userId: string | null): Promise<Array<{ id: string; label: string }>>;
  /** What this record puts on the form, or null when it is not here. */
  data(orgId: string, recordId: string, userId: string | null): Promise<PrintFormData | null>;
}

export const PrintLayoutSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    logo_file_id: z.string().uuid().nullable().optional(),
    blocks: z
      .array(z.object({ id: z.string().min(1).max(60), on: z.boolean(), label: z.string().max(120).optional(), text: z.string().max(4000).optional() }).strict())
      .max(60)
      .default([]),
    columns: z.array(z.object({ id: z.string().min(1).max(60), on: z.boolean(), label: z.string().max(80).optional() }).strict()).max(40).default([]),
  })
  .strict();
export type PrintLayout = z.infer<typeof PrintLayoutSchema>;

/** A shop's own wording block: `text:<anything>`. */
export const OWN_TEXT_PREFIX = "text:";

export interface ResolvedPrintBlock {
  id: string;
  label: string;
  kind: PrintBlockDecl["kind"];
  on: boolean;
  locked: boolean;
  text: string;
  own: boolean;
}
export interface ResolvedPrintColumn {
  id: string;
  label: string;
  on: boolean;
  locked: boolean;
  align?: "right";
}
export interface ResolvedPrintForm {
  title: string | null;
  logo_file_id: string | null;
  blocks: ResolvedPrintBlock[];
  columns: ResolvedPrintColumn[];
}

/** The layout applied to the declaration: the shop's order first, anything the
 *  form has gained since sits after its standard neighbour, unknown ids dropped, locked
 *  pieces always on. */
export function resolvePrintForm(decl: Pick<PrintFormDecl, "blocks" | "columns">, layout: PrintLayout | null): ResolvedPrintForm {
  const block = (d: PrintBlockDecl, over?: PrintLayout["blocks"][number]): ResolvedPrintBlock => ({
    id: d.id,
    label: over?.label?.trim() || d.label,
    kind: d.kind,
    on: d.locked ? true : over ? over.on : !d.optional,
    locked: !!d.locked,
    text: over?.text ?? d.text ?? "",
    own: false,
  });
  const blocks: ResolvedPrintBlock[] = [];
  for (const over of layout?.blocks ?? []) {
    if (blocks.some((b) => b.id === over.id)) continue;
    const d = decl.blocks.find((b) => b.id === over.id);
    if (d) blocks.push(block(d, over));
    else if (over.id.startsWith(OWN_TEXT_PREFIX)) blocks.push({ id: over.id, label: over.label?.trim() || "Wording", kind: "text", on: over.on, locked: false, text: over.text ?? "", own: true });
  }
  decl.blocks.forEach((d, i) => {
    if (blocks.some((b) => b.id === d.id)) return;
    const before = decl.blocks.slice(0, i).reverse().find((p) => blocks.some((b) => b.id === p.id));
    const at = before ? blocks.findIndex((b) => b.id === before.id) + 1 : layout?.blocks.length ? 0 : blocks.length;
    blocks.splice(at, 0, block(d));
  });
  const column = (d: PrintColumnDecl, over?: PrintLayout["columns"][number]): ResolvedPrintColumn => ({
    id: d.id,
    label: over?.label?.trim() || d.label,
    on: d.locked ? true : over ? over.on : !d.optional,
    locked: !!d.locked,
    ...(d.align ? { align: d.align } : {}),
  });
  const columns: ResolvedPrintColumn[] = [];
  for (const over of layout?.columns ?? []) {
    const d = decl.columns.find((c) => c.id === over.id);
    if (d && !columns.some((c) => c.id === d.id)) columns.push(column(d, over));
  }
  for (const d of decl.columns) if (!columns.some((c) => c.id === d.id)) columns.push(column(d));
  return { title: layout?.title?.trim() || null, logo_file_id: layout?.logo_file_id ?? null, blocks, columns };
}

export type PrintSection =
  | { kind: "heading"; text: string }
  | { kind: "lines"; id: string; label: string | null; lines: string[] }
  | { kind: "table"; columns: ResolvedPrintColumn[]; rows: string[][] }
  | { kind: "signature"; text: string };

/** What the form says, in order. The HTML page and any PDF are both drawn from
 *  this, so a preview and a sent document cannot disagree. */
export function printSections(form: ResolvedPrintForm, data: PrintFormData): PrintSection[] {
  const out: PrintSection[] = [];
  out.push({ kind: "heading", text: `${form.title ?? data.title}${data.number ? ` ${data.number}` : ""}` });
  for (const b of form.blocks) {
    if (!b.on) continue;
    if (b.kind === "table") {
      const columns = form.columns.filter((c) => c.on);
      if (columns.length) out.push({ kind: "table", columns, rows: data.rows.map((r) => columns.map((c) => r[c.id] ?? "")) });
    } else if (b.kind === "signature") {
      out.push({ kind: "signature", text: b.text || b.label });
    } else if (b.kind === "text") {
      if (b.text.trim()) out.push({ kind: "lines", id: b.id, label: null, lines: b.text.split("\n") });
    } else {
      const lines = data.blocks[b.id] ?? [];
      if (lines.length) out.push({ kind: "lines", id: b.id, label: b.kind === "fields" ? b.label : null, lines });
    }
  }
  return out;
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function printHtml(form: ResolvedPrintForm, data: PrintFormData, logoDataUri?: string | null, labels: readonly RecordLabel[] = []): string {
  const body = printSections(form, data)
    .map((s) => {
      if (s.kind === "heading") return `<h1>${escape(s.text)}</h1>`;
      if (s.kind === "signature") return `<div class="sign"><p>${escape(s.text)}</p><p>Signature: ______________________ &nbsp; Date: ____________</p></div>`;
      if (s.kind === "lines") return `<section>${s.label ? `<h2>${escape(s.label)}</h2>` : ""}${s.lines.map((l) => `<p>${escape(l) || "&nbsp;"}</p>`).join("")}</section>`;
      const cell = (tag: "td" | "th", text: string, i: number) => `<${tag}${s.columns[i]?.align === "right" ? ' class="r"' : ""}>${escape(text)}</${tag}>`;
      return `<table><thead><tr>${s.columns.map((c, i) => cell("th", c.label, i)).join("")}</tr></thead><tbody>${s.rows.map((r) => `<tr>${r.map((v, i) => cell("td", v, i)).join("")}</tr>`).join("")}</tbody></table>`;
    })
    .join("\n");
  const markings = labels.length ? `<div class="sensitivity">${labels.map((label) => `<p><strong>${escape(label.banner)}</strong>${label.handling ? ` · ${escape(label.handling)}` : ""}</p>`).join("")}</div>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(`${form.title ?? data.title} ${data.number}`.trim())}</title>
<style>
@page { margin: 16mm; }
body { font: 13px system-ui, sans-serif; color: #111; background: #fff; margin: 16px auto; max-width: 900px; padding: 0 12px; overflow-wrap: anywhere; }
h1 { font-size: 22px; } h2 { font-size: 13px; margin: 12px 0 2px; } p { margin: 2px 0; }
table { width: 100%; border-collapse: collapse; margin: 12px 0; } th, td { text-align: left; padding: 6px; border-bottom: 1px solid #ccc; vertical-align: top; }
.r { text-align: right; } thead { display: table-header-group; } tr, .sign { break-inside: avoid; } .sign { margin-top: 28px; }
.sensitivity { border-block: 2px solid #111; padding: 4px 0; font-size: 11px; }
.print-document > thead { display: table-header-group; } .print-document > tfoot { display: table-footer-group; }
.print-document > tbody > tr { break-inside: auto; } .print-document > :is(thead, tbody, tfoot) > tr > td { border: 0; padding: 0; }
img { max-width: 180px; max-height: 80px; }
@media print { body { margin: 0; padding: 0; max-width: none; } }
</style></head><body>
${markings ? `<table class="print-document"><thead><tr><td>${markings}</td></tr></thead><tbody><tr><td>` : ""}
${logoDataUri ? `<img alt="" src="${escape(logoDataUri)}">\n` : ""}${body}
${markings ? `</td></tr></tbody><tfoot><tr><td>${markings}</td></tr></tfoot></table>` : ""}
</body></html>`;
}

export interface PlatformPrintForms {
  /** A module says what it prints. Idempotent by id. */
  register(decl: PrintFormDecl): void;
  /** The workspace's layout for a form, or null for the standard one. */
  layout(orgId: string, formId: string): Promise<PrintLayout | null>;
}
