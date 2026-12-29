// The sheet that travels with a job: what it is, its routing with a QR and
// sign-off boxes for every operation, and its notes.
import { platform } from "@cobblr/platform-contract";
import { poText } from "@cobblr/platform-contract/po-text";
import { countOf } from "@cobblr/platform-contract/plural";
import { dayLabel } from "@cobblr/platform-contract/day";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import QRCode from "qrcode";
import type { Job } from "./jobs.js";

const PAGE: [number, number] = [595.28, 841.89];
const EDGE = 40;
const QR = 74;

/** The address a traveler's QR opens: the job, at that operation when one is named. */
export function operationUrl(base: string, slug: string, jobId: string, operationId?: string): string {
  return `${base.replace(/\/+$/, "")}/w/${encodeURIComponent(slug)}/builds/jobs/${jobId}${operationId ? `?op=${operationId}` : ""}`;
}

function drawQr(page: PDFPage, text: string, x: number, top: number, size: number): void {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const cell = size / (modules.size + 8);
  for (let r = 0; r < modules.size; r++) {
    for (let c = 0; c < modules.size; c++) {
      // A hair over one cell, or a printer leaves white lines between them.
      if (modules.get(r, c)) page.drawRectangle({ x: x + (c + 4) * cell, y: top - (r + 5) * cell, width: cell * 1.02, height: cell * 1.02, color: rgb(0, 0, 0) });
    }
  }
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const row of text.split(/\r?\n/)) {
    let line = "";
    for (const word of row.split(/\s+/).filter(Boolean)) {
      let rest = word;
      const next = line ? `${line} ${rest}` : rest;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      while (font.widthOfTextAtSize(rest, size) > width) {
        let n = rest.length - 1;
        while (n > 1 && font.widthOfTextAtSize(rest.slice(0, n), size) > width) n--;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

/** The sheet as it leaves, on screen or to a printer: a labelled job, build or order carries its banner. */
export async function travelerLeaves(orgId: string, job: Job, at: { base: string; slug: string }, how: string): Promise<Uint8Array> {
  const about = [{ kind: "builds:job", id: job.id }, { kind: "builds:build", id: job.build_id }, ...(job.source_kind && job.source_id ? [{ kind: job.source_kind, id: job.source_id }] : [])];
  return platform().recordAccess.pdfLeaves(orgId, about, await travelerPdf(job, at, orgId), { how, detail: `Traveler ${job.job_no}` });
}

export async function travelerPdf(job: Job, at: { base: string; slug: string }, orgId?: string): Promise<Uint8Array> {
  await platform().recordAccess.assertPaperReadable({ job_no: job.job_no, part: job.part, qty: job.qty, due_date: job.due_date, customer: job.customer, customer_po: job.customer_po, spec: job.spec, notes: job.notes,
    operations: job.operations?.map((op) => ({ name: op.name, description: op.description, work_centre: op.work_centre, setup_minutes: op.setup_minutes, est_minutes: op.est_minutes, required_skill: op.required_skill, status: op.status })) }, orgId);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Traveler ${job.job_no}`);
  const plain = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const grey = rgb(0.35, 0.35, 0.35);
  // The built-in faces carry Latin only; anything else stays visible as its code.
  const safe = (s: string) => [...s].map((c) => { if (c === "\n") return c; try { plain.encodeText(c); return c; } catch { return `\\u{${c.codePointAt(0)!.toString(16)}}`; } }).join("");

  let page = pdf.addPage(PAGE);
  let y = PAGE[1] - EDGE;
  const room = (need: number) => {
    if (y - need >= EDGE + 14) return;
    page = pdf.addPage(PAGE);
    y = PAGE[1] - EDGE;
    page.drawText(safe(`${job.job_no}${job.item_rev ? ` · Revision ${job.item_rev}` : ""} · ${job.part}`).slice(0, 90), { x: EDGE, y: y - 10, font: bold, size: 10 });
    y -= 24;
  };
  const write = (text: string, x: number, width: number, size: number, font = plain, color = rgb(0, 0, 0)) => {
    for (const line of wrap(safe(text), font, size, width)) {
      room(size + 4);
      page.drawText(line, { x, y: y - size, font, size, color });
      y -= size + 4;
    }
  };

  const wide = PAGE[0] - EDGE * 2;
  const qrTop = y;
  drawQr(page, operationUrl(at.base, at.slug, job.id), PAGE[0] - EDGE - QR, qrTop, QR);
  write(job.job_no, EDGE, wide - QR - 12, 26, bold);
  y -= 2;
  write(job.part, EDGE, wide - QR - 12, 15, bold);
  if (job.item_rev) write(`Revision ${job.item_rev}`, EDGE, wide - QR - 12, 15, bold);
  write(`Quantity ${job.qty}${job.due_date ? ` · Due ${dayLabel(job.due_date, { day: "numeric", month: "short", year: "numeric" }, "en-GB")}` : ""}`, EDGE, wide - QR - 12, 12);
  if (job.customer) write(`Customer: ${job.customer}${job.customer_po ? ` · PO ${job.customer_po}` : ""}`, EDGE, wide - QR - 12, 11);
  else if (job.customer_po) write(poText(job.customer_po), EDGE, wide - QR - 12, 11);
  if (page === pdf.getPage(0)) y = Math.min(y, qrTop - QR);
  y -= 6;
  for (const [label, text] of [["Specification", job.spec], ["Notes", job.notes]] as const) {
    if (!text) continue;
    room(30);
    write(label, EDGE, wide, 9, bold, grey);
    write(text, EDGE, wide, 11);
    y -= 6;
  }

  const textWidth = wide - QR - 24;
  for (const [i, op] of job.operations.entries()) {
    const facts = [
      op.work_centre,
      op.setup_minutes ? `Setup ${op.setup_minutes} min` : null,
      op.est_minutes ? `${op.est_minutes} min each` : null,
      op.required_skill ? `Needs ${op.required_skill}` : null,
      op.status === "skipped" ? "Skipped" : null,
    ].filter(Boolean).join(" · ");
    const words = op.description ? wrap(safe(op.description), plain, 10, textWidth) : [];
    // The QR, the name and the boxes stay on one page; only a long instruction runs on.
    room(Math.max(QR, 40 + Math.min(words.length, 20) * 14) + 48);
    page.drawLine({ start: { x: EDGE, y }, end: { x: PAGE[0] - EDGE, y }, thickness: 0.8, color: grey });
    y -= 8;
    const top = y, on = page;
    drawQr(page, operationUrl(at.base, at.slug, job.id, op.id), PAGE[0] - EDGE - QR, top, QR);
    write(`${i + 1}. ${op.name}`, EDGE, textWidth, 13, bold);
    if (facts) write(facts, EDGE, textWidth, 10, plain, grey);
    for (const line of words) write(line, EDGE, textWidth, 10);
    if (page === on) y = Math.min(y, top - QR);
    y -= 4;
    room(38);
    const boxes = ["Good", "Scrap", "Rework", "By", "Date"], widths = [0.14, 0.14, 0.14, 0.34, 0.24];
    let x = EDGE;
    for (const [n, label] of boxes.entries()) {
      const width = wide * widths[n]!;
      page.drawRectangle({ x, y: y - 30, width, height: 30, borderColor: grey, borderWidth: 0.8 });
      page.drawText(label, { x: x + 4, y: y - 9, font: plain, size: 7, color: grey });
      x += width;
    }
    y -= 40;
  }

  const pages = pdf.getPages();
  for (const [n, p] of pages.entries()) p.drawText(safe(`${job.job_no} · ${countOf(job.operations.length, "operation")} · page ${n + 1} of ${pages.length}`), { x: EDGE, y: 24, font: plain, size: 8, color: grey });
  return pdf.save();
}
