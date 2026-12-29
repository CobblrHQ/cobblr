// The ledger's actions: the same service calls as the routes in books.ts.
import { platform, readJsonArg } from "@cobblr/platform-contract";
import { LedgerRefused } from "../ledger.js";
import { addPeriod, EntryInput, findPeriod, PeriodInput, postManualEntry, readReport, removePeriod, REPORTS, reverse, setBooks, setPeriodStatus } from "../service.js";
import { booksAction, readArgs, text } from "./action-kit.js";

const whenOk = (step: (r: Record<string, unknown>) => { action_id: string; args: Record<string, unknown>; puts_back?: string[] } | null) =>
  (result: unknown) => {
    const r = result as Record<string, unknown> | null;
    return r?.ok === true ? step(r) : null;
  };

export function registerLedgerActions(): void {
  booksAction("accounting.post-entry", async (db, who, args) => {
    const input = readArgs(EntryInput, {
      memo: args.memo, lines: readJsonArg(args, "lines"),
      ...(text(args.date) ? { date: args.date } : {}), ...(text(args.currency) ? { currency: args.currency } : {}), ...(args.rate != null ? { rate: Number(args.rate) } : {}),
    });
    const e = await postManualEntry(db, who, input);
    return { entry_id: e.id, number: e.number, date: e.entry_date, summary: `Entry ${e.number} posted on ${e.entry_date}: ${e.memo}` };
  });
  platform().actions.registerUndo("accounting.post-entry", whenOk((r) => ({ action_id: "accounting:reverse-entry", args: { entry_id: r.entry_id } })));

  booksAction("accounting.reverse-entry", async (db, who, args) => {
    const e = await reverse(db, who, text(args.entry_id) ?? "", { date: text(args.date), memo: text(args.memo) });
    return { reversal_id: e.id, number: e.number, summary: `Entry ${e.number} posted: ${e.memo}` };
  });

  booksAction("accounting.read-report", async (db, who, args) => {
    const name = REPORTS.find((r) => r === text(args.report));
    if (!name) throw new LedgerRefused("which_report", `Which report: ${REPORTS.join(", ")}?`, 400);
    return { data: await readReport(db, who, name, { from: text(args.from), to: text(args.to) }) };
  });

  booksAction("accounting.add-period", async (db, who, args) => {
    const p = await addPeriod(db, who, readArgs(PeriodInput, { name: args.name, starts_on: args.starts_on, ends_on: args.ends_on }));
    return { period_id: p.id, summary: `${p.name} added, ${p.starts_on} to ${p.ends_on}` };
  });
  platform().actions.registerUndo("accounting.add-period", whenOk((r) => ({ action_id: "accounting:remove-period", args: { period: r.period_id }, puts_back: [String(r.period_id)] })));

  booksAction("accounting.remove-period", async (db, who, args) => {
    const p = await findPeriod(db, text(args.period) ?? "");
    await removePeriod(db, who, p.id);
    return { name: p.name, starts_on: p.starts_on, ends_on: p.ends_on, summary: `${p.name} removed. Its entries stay.` };
  });
  // UNDO: adding it back is refused over a period added since that overlaps its days; a removed period has nothing else to change.
  platform().actions.registerUndo("accounting.remove-period", whenOk((r) => ({ action_id: "accounting:add-period", args: { name: r.name, starts_on: r.starts_on, ends_on: r.ends_on } })));

  booksAction("accounting.set-period", async (db, who, args) => {
    const status = (["open", "closed", "locked"] as const).find((s) => s === text(args.status));
    if (!status) throw new LedgerRefused("which_status", "Set it to open, closed or locked.", 400);
    const { period, was } = await setPeriodStatus(db, who, text(args.period) ?? "", status);
    return { period_id: period.id, was, status, summary: was === status ? `${period.name} was already ${status}` : `${period.name} is now ${status}` };
  });
  platform().actions.registerUndo("accounting.set-period", whenOk((r) => (r.status === "locked" || r.was === r.status ? null : { action_id: "accounting:set-period", args: { period: r.period_id, status: r.was }, puts_back: [String(r.period_id)] })));

  booksAction("accounting.set-books", async (db, who, args) => {
    const books = (["cobblr", "elsewhere"] as const).find((s) => s === text(args.books));
    const starts = text(args.starts_on);
    if ((text(args.books) && !books) || (!books && !starts)) throw new LedgerRefused("which_books", "Say cobblr or elsewhere, or the day the books start.", 400);
    const r = await setBooks(db, who, { ...(books ? { books } : {}), ...(starts ? { starts_on: starts } : {}) });
    return { ...r, summary: `${r.books === "cobblr" ? "The books are kept in Cobblr" : "The books are kept elsewhere, so nothing is posted here"}, starting ${r.starts_on}` };
  });
  platform().actions.registerUndo("accounting.set-books", whenOk((r) => {
    const was = r.was as { books: string; starts_on: string };
    return was.books === r.books && was.starts_on === r.starts_on ? null : { action_id: "accounting:set-books", args: was };
  }));
}
