// Opening balances from the program a shop leaves.
//   POST /opening/check   what the import would do, nothing written
//   POST /opening         the import
import { Router, type Request } from "express";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { readJsonArg } from "@cobblr/platform-contract";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { checkOpening, importOpening, OpeningInput } from "../opening.js";
import { booksAction, readArgs } from "./action-kit.js";
import { badBody, booksHandler } from "./util.js";

export const openingRouter = Router({ mergeParams: true });
const whoOf = (req: Request) => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });

// AI-ACTION: accounting:import-opening
openingRouter.post("/opening/check", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:import-opening"))) return;
  const body = OpeningInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await checkOpening(tenantDb(req), whoOf(req), body.data));
}));

// AI-ACTION: accounting:import-opening
openingRouter.post("/opening", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:import-opening"))) return;
  const body = OpeningInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await importOpening(tenantDb(req), whoOf(req), body.data));
}));

export function registerOpeningAction(): void {
  booksAction("accounting.import-opening", async (db, who, args) => {
    const list = (k: string) => (args[k] === undefined || args[k] === null || args[k] === "" ? {} : { [k]: readJsonArg(args, k) });
    const input = readArgs(OpeningInput, { ...list("trial_balance"), ...list("receivable"), ...list("payable"), accept_differences: args.accept_differences === true });
    if (args.check === true) return { data: await checkOpening(db, who, input) };
    const r = await importOpening(db, who, input);
    return { data: r, summary: `Opening balances as of ${r.as_of}: ${r.new_items} open ${r.new_items === 1 ? "item" : "items"}${r.entry_number ? `, and entry ${r.entry_number}` : ""}` };
  });
}
