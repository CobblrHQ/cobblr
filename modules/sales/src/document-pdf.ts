import { PDFDocument, StandardFonts } from "pdf-lib";
import { documentText, type SalesDocument, type DocumentPayment } from "./invoice.js";
import { platform } from "@cobblr/platform-contract";
import { printSections, resolvePrintForm, type PrintLayout } from "@cobblr/platform-contract/print-form";
import { documentFormData, INVOICE_BLOCKS, MONEY_COLUMNS, QUOTE_BLOCKS } from "./print-forms.js";

/** The shop's layout for this kind, with its logo, or nothing for the standard form. */
export async function shopForm(orgId: string, kind: SalesDocument["kind"], added?: () => Promise<string[]>): Promise<ShopForm | null> {
  const layout = await platform().printForms?.layout(orgId, `sales:${kind}`);
  if (!layout) return null;
  let logo: SalesDocument["logo"] = null;
  if (layout.logo_file_id) {
    const file = await platform().files.read(orgId, layout.logo_file_id, "original");
    if (file && ["image/png", "image/jpeg"].includes(file.mimeType) && file.bytes.length <= 1_000_000) logo = { mime: file.mimeType as "image/png" | "image/jpeg", base64: Buffer.from(file.bytes).toString("base64") };
  }
  return { layout, logo, added: added ? await added() : [] };
}
export interface ShopForm { layout: PrintLayout; logo: SalesDocument["logo"]; added?: string[] }

/** The laid-out form as the lines the PDF draws. */
export function shopFormText(document: SalesDocument, payment: DocumentPayment, layout: PrintLayout, added: string[] = []): string {
  const blocks = document.kind === "quote" ? QUOTE_BLOCKS : INVOICE_BLOCKS;
  const form = resolvePrintForm({ blocks, columns: MONEY_COLUMNS }, layout);
  const out: string[] = [];
  for (const s of printSections(form, documentFormData(document, payment, added))) {
    if (s.kind === "heading") out.push(s.text);
    else if (s.kind === "signature") out.push("", s.text, "Signature: ______________________   Date: ____________");
    else if (s.kind === "lines") out.push("", ...(s.label ? [s.label] : []), ...s.lines);
    else out.push("", s.columns.map((c) => c.label).join(" | "), ...s.rows.map((r) => r.join(" | ")));
  }
  return out.join("\n");
}

export async function documentPdf(document: SalesDocument, payment: DocumentPayment = { paid: false, paid_on: null }, shop: ShopForm | null = null): Promise<Uint8Array> {
  await platform().recordAccess.assertPaperReadable({ document, payment, shop });
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${document.kind === "quote" ? "Quote" : "Invoice"} ${document.number}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  let page = pdf.addPage([595.28, 841.89]);
  let y = page.getHeight() - 48;
  const mark = shop?.logo ?? document.logo;
  if (mark) {
    const bytes = Buffer.from(mark.base64, "base64");
    const image = mark.mime === "image/png" ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
    const size = image.scaleToFit(140, 65);
    page.drawImage(image, { x: 48, y: y - size.height, ...size });
    y -= size.height + 22;
  }
  // Keep unsupported characters visible as Unicode escapes, as the insurance PDF does.
  const printable = (s: string) => [...s].map(c => { try { font.encodeText(c); return c; } catch { return `\\u{${c.codePointAt(0)!.toString(16)}}`; } }).join("");
  const draw = (text: string, size: number) => {
    if (y < 48) { page = pdf.addPage([595.28, 841.89]); y = page.getHeight() - 48; }
    page.drawText(text, { x: 48, y, font, size });
    y -= size + 7;
  };
  for (const [index, row] of (shop ? shopFormText(document, payment, shop.layout, shop.added) : documentText(document, payment)).split("\n").entries()) {
    const size = index < 2 ? 16 : 10;
    let line = "";
    for (const c of printable(row)) {
      if (font.widthOfTextAtSize(line + c, size) > page.getWidth() - 96) { draw(line, size); line = ""; }
      line += c;
    }
    draw(line, size);
  }
  return pdf.save();
}
