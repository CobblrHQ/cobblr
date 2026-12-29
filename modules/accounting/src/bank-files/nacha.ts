// The ACH file a shop gives its bank to pay vendors: one NACHA CCD batch of
// credits, 94 characters a record, in blocks of ten.
import { ascii, dateParts, wholeCents } from "./fields.js";

export interface AchOrigin { routing: string; bank_name: string; company_name: string; company_id: string /* 10 chars, e.g. 1+EIN */ }
export interface AchPayment { id: string; name: string; routing: string; account: string; account_type: "checking" | "savings"; amount: number /* USD */; reference?: string }

export function routingIsValid(routing: string): boolean {
  if (!/^\d{9}$/.test(routing)) return false;
  return [...routing].reduce((sum, c, i) => sum + Number(c) * [3, 7, 1][i % 3]!, 0) % 10 === 0;
}

/** Text: left-justified, space-filled, cut to the field. Only for names and notes. */
const text = (value: string, width: number) => ascii(value).toUpperCase().slice(0, width).padEnd(width);
/** Numbers: right-justified, zero-filled, and never cut. */
function num(value: number, width: number, what: string): string {
  const s = String(value);
  if (s.length > width) throw new Error(`The ${what} is too large for an ACH file.`);
  return s.padStart(width, "0");
}

export function nachaFile(o: AchOrigin, p: { payments: AchPayment[]; effective_on: string; created_at: string; file_id?: string; batch_number?: number; description?: string }): string {
  if (!routingIsValid(o.routing)) throw new Error(`The bank's routing number "${o.routing}" is not valid.`);
  if (!/^[ -~]{10}$/.test(o.company_id)) throw new Error("The ACH company ID must be exactly 10 characters.");
  if (!p.payments.length) throw new Error("There are no payments to put in the ACH file.");
  const fileId = p.file_id ?? "A";
  if (!/^[A-Z0-9]$/.test(fileId)) throw new Error("The file ID must be one letter A to Z or digit.");
  const batchNumber = p.batch_number ?? 1;
  if (!Number.isInteger(batchNumber) || batchNumber < 1) throw new Error("The batch number must be a whole number above 0.");
  const [, day, hh, mm] = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(p.created_at) ?? [];
  if (!day || !hh || !mm) throw new Error(`"${p.created_at}" is not a time written as YYYY-MM-DDTHH:MM.`);
  const yymmdd = (value: string) => { const { y, m, d } = dateParts(value); return `${y.slice(2)}${m}${d}`; };
  const odfi = o.routing.slice(0, 8);
  const batch = num(batchNumber, 7, "batch number");

  let hash = 0, total = 0;
  const entries = p.payments.map((pay, i) => {
    const who = `"${pay.name}"`;
    if (!routingIsValid(pay.routing)) throw new Error(`The routing number for ${who} is not valid.`);
    if (pay.account.length > 17) throw new Error(`The account number for ${who} is longer than 17 characters.`);
    if (!/^[A-Za-z0-9-]+$/.test(pay.account)) throw new Error(`The account number for ${who} may hold only letters, digits and hyphens.`);
    if (!ascii(pay.name)) throw new Error(`The name ${who} has no characters an ACH file can carry.`);
    const cents = wholeCents(pay.amount);
    if (cents <= 0) throw new Error(`The amount for ${who} must be above 0.`);
    hash += Number(pay.routing.slice(0, 8));
    total += cents;
    return `6${pay.account_type === "savings" ? "32" : "22"}${pay.routing}${text(pay.account, 17)}${num(cents, 10, `amount for ${who}`)}${text(pay.reference ?? pay.id, 15)}${text(pay.name, 22)}  0${odfi}${num(i + 1, 7, "payment count")}`;
  });
  const entryHash = String(hash % 1e10).padStart(10, "0");
  const zero = "0".repeat(12), credit = num(total, 12, "total of the payments");

  const records = [
    `101 ${o.routing}${text(o.company_id, 10)}${yymmdd(day)}${hh}${mm}${fileId}094101${text(o.bank_name, 23)}${text(o.company_name, 23)}${" ".repeat(8)}`,
    `5220${text(o.company_name, 16)}${" ".repeat(20)}${text(o.company_id, 10)}CCD${text(p.description ?? "VENDOR PAY", 10)}${yymmdd(day)}${yymmdd(p.effective_on)}   1${odfi}${batch}`,
    ...entries,
    `8220${num(entries.length, 6, "payment count")}${entryHash}${zero}${credit}${text(o.company_id, 10)}${" ".repeat(25)}${odfi}${batch}`,
  ];
  const blocks = Math.ceil((records.length + 1) / 10);
  records.push(`9000001${num(blocks, 6, "block count")}${num(entries.length, 8, "payment count")}${entryHash}${zero}${credit}${" ".repeat(39)}`);
  while (records.length % 10) records.push("9".repeat(94));
  return `${records.join("\n")}\n`;
}
