// The positive-pay file: the checks the shop really wrote, in the column layout
// its bank asks for, so the bank can refuse any other.
import { z } from "zod";
import { csvCell } from "@cobblr/platform-contract/csv";
import { ascii, dateParts, wholeCents } from "./fields.js";

export interface IssuedCheck { number: number; amount: number; date: string; payee: string; status: "issued" | "void" }
export interface PositivePayLayout {
  format: "csv" | "fixed";
  header: boolean;
  date_format: "YYYY-MM-DD" | "YYYYMMDD" | "MMDDYYYY" | "MM/DD/YYYY" | "MMDDYY";
  amount: "decimal" | "cents";
  issued_code: string;
  void_code: string;
  line_end: "crlf" | "lf";
  fields: Array<{ field: "account" | "routing" | "number" | "date" | "amount" | "payee" | "status" | "blank"; width?: number; align?: "left" | "right"; pad?: "space" | "zero"; text?: string /* constant for blank */ }>;
}
type Field = PositivePayLayout["fields"][number];

const alignOf = (f: Field) => f.align ?? (f.field === "number" || f.field === "amount" ? "right" : "left");

export const GENERIC_CSV: PositivePayLayout = {
  format: "csv", header: true, date_format: "MM/DD/YYYY", amount: "decimal", issued_code: "I", void_code: "V", line_end: "crlf",
  fields: [{ field: "account" }, { field: "number" }, { field: "date" }, { field: "amount" }, { field: "payee" }, { field: "status" }],
};

/**
 * No header, CRLF, 128 characters a line:
 *   columns   1-17   account number, right, zero-filled
 *   columns  18-27   check number, right, zero-filled
 *   columns  28-35   issue date, YYYYMMDD
 *   columns  36-47   amount in cents, right, zero-filled
 *   column      48   I issued, V void
 *   columns  49-128  payee, left, space-filled, cut at 80
 */
export const GENERIC_FIXED: PositivePayLayout = {
  format: "fixed", header: false, date_format: "YYYYMMDD", amount: "cents", issued_code: "I", void_code: "V", line_end: "crlf",
  fields: [
    { field: "account", width: 17, align: "right", pad: "zero" },
    { field: "number", width: 10, pad: "zero" },
    { field: "date", width: 8 },
    { field: "amount", width: 12, pad: "zero" },
    { field: "status", width: 1 },
    { field: "payee", width: 80 },
  ],
};

const FieldSchema = z.object({
  field: z.enum(["account", "routing", "number", "date", "amount", "payee", "status", "blank"]),
  width: z.number().int().min(1).max(500).optional(),
  align: z.enum(["left", "right"]).optional(),
  pad: z.enum(["space", "zero"]).optional(),
  text: z.string().max(500).regex(/^[ -~]*$/).optional(),
}).strict();

export const PositivePayLayoutSchema = z.object({
  format: z.enum(["csv", "fixed"]),
  header: z.boolean(),
  date_format: z.enum(["YYYY-MM-DD", "YYYYMMDD", "MMDDYYYY", "MM/DD/YYYY", "MMDDYY"]),
  amount: z.enum(["decimal", "cents"]),
  issued_code: z.string().min(1).max(20).regex(/^[ -~]+$/),
  void_code: z.string().min(1).max(20).regex(/^[ -~]+$/),
  line_end: z.enum(["crlf", "lf"]),
  fields: z.array(FieldSchema).min(1).max(40),
}).strict().superRefine((l, ctx) => {
  const refuse = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  for (const needed of ["number", "amount"] as const) if (!l.fields.some((f) => f.field === needed)) refuse(`The layout has no ${needed} field.`);
  if (l.format !== "fixed") return;
  for (const f of l.fields) {
    if (!f.width) refuse(`The ${f.field} field needs a width in a fixed-width layout.`);
    else if ((f.text?.length ?? 0) > f.width) refuse("A constant is longer than its field.");
    // Zeros after a number would change it.
    if (f.pad === "zero" && alignOf(f) === "left") refuse(`The ${f.field} field cannot be zero-filled and left-aligned.`);
  }
});

export function positivePayFile(checks: IssuedCheck[], bank: { account: string; routing: string }, layout: PositivePayLayout): string {
  const l = PositivePayLayoutSchema.parse(layout);
  const hasStatus = l.fields.some((f) => f.field === "status");

  const value = (c: IssuedCheck, f: Field): string => {
    switch (f.field) {
      case "account": return ascii(bank.account);
      case "routing": return ascii(bank.routing);
      case "number": return String(c.number);
      case "payee": return ascii(c.payee);
      case "status": return c.status === "void" ? l.void_code : l.issued_code;
      case "blank": return f.text ?? "";
      case "amount": {
        const cents = wholeCents(c.amount);
        return l.amount === "cents" ? String(cents) : (cents / 100).toFixed(2);
      }
      case "date": {
        const { y, m, d } = dateParts(c.date);
        return { "YYYY-MM-DD": `${y}-${m}-${d}`, YYYYMMDD: `${y}${m}${d}`, MMDDYYYY: `${m}${d}${y}`, "MM/DD/YYYY": `${m}/${d}/${y}`, MMDDYY: `${m}${d}${y.slice(2)}` }[l.date_format];
      }
    }
  };
  const fixed = (s: string, f: Field): string => {
    const fill = f.pad === "zero" ? "0" : " ";
    return alignOf(f) === "right" ? s.padStart(f.width!, fill) : s.padEnd(f.width!, fill);
  };

  const rows = checks.map((c) => {
    if (!Number.isSafeInteger(c.number) || c.number < 1) throw new Error(`"${c.number}" is not a check number.`);
    if (wholeCents(c.amount) < (c.status === "void" ? 0 : 1)) throw new Error(`Check ${c.number} has an amount that is not above 0.`);
    // Without a status column the bank would read a voided check as one to pay.
    if (c.status === "void" && !hasStatus) throw new Error(`Check ${c.number} is void and this layout has no status field to say so.`);
    const cells = l.fields.map((f) => {
      const s = value(c, f);
      if (l.format === "csv") return csvCell(s);
      if (f.field !== "payee" && s.length > f.width!) throw new Error(`Check ${c.number}: the ${f.field} "${s}" does not fit in ${f.width} characters.`);
      return fixed(s.slice(0, f.width), f);
    });
    return cells.join(l.format === "csv" ? "," : "");
  });
  if (l.header) rows.unshift(l.fields.map((f) => (l.format === "csv" ? csvCell(f.field) : f.field.slice(0, f.width).padEnd(f.width!))).join(l.format === "csv" ? "," : ""));
  const end = l.line_end === "crlf" ? "\r\n" : "\n";
  return rows.map((r) => r + end).join("");
}
