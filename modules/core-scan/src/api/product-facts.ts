// An item was opened with fields still empty: look them up, and say whether an
// AI would have read more (services/research-pass.ts). A record filed a while
// ago is told what can be filled in on it instead (services/missing-details.ts),
// and so is its list.

import { Router, type Request } from "express";
import { z } from "zod";
import { asyncHandler, badBody } from "./util.js";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { sessionUser, tenantContext } from "../db.js";
import { offeredLists, openedRecord, reviewOffers, type Person } from "../services/missing-details.js";
import { openedForFacts } from "../services/research-pass.js";

export const productFactsRouter: Router = Router({ mergeParams: true });

const OpenedBody = z
  .object({ item_id: z.string().uuid().optional(), record_id: z.string().uuid().optional(), kind: z.string().min(1).max(200).optional() })
  .refine((b) => !!b.item_id !== !!b.record_id, { message: "item_id or record_id" });

const asker = (req: Request): Person => {
  const ctx = tenantContext(req);
  return { orgId: ctx.org.id, userId: sessionUser(req).id, role: ctx.role };
};

// POST /product-facts/opened {item_id} | {record_id, kind?}: answers at once;
// what is found lands on the item, or is offered on the record.
// AI-REACH: exempt the page asking for what it is about to show; the assistant reads the filled field and its source on the record, a scan it adds is looked up by itself, and core-scan:missing-details says what can be filled in
productFactsRouter.post(
  "/product-facts/opened",
  asyncHandler(async (req, res) => {
    const parsed = OpenedBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    // Looking is not a change a person who may only look can cause.
    if (!roleSatisfies(ctx.role, ["owner", "admin", "member"])) {
      res.json({ looking: false, connect_ai: false });
      return;
    }
    const mayConnect = roleSatisfies(ctx.role, ["owner", "admin"]);
    const { item_id, record_id, kind } = parsed.data;
    res.json(record_id ? await openedRecord(asker(req), record_id, kind ?? null, mayConnect) : await openedForFacts(ctx.org.id, item_id!, sessionUser(req).id, mayConnect));
  }),
);

// GET /missing-details?kind=: what a list says above its rows, or null.
// AI-REACH: action core-scan:missing-details
productFactsRouter.get(
  "/missing-details",
  asyncHandler(async (req, res) => {
    const q = z.object({ kind: z.string().min(1).max(200) }).safeParse(req.query);
    if (!q.success) return badBody(res, q.error);
    res.json({ offer: (await offeredLists(asker(req), q.data.kind))[0] ?? null });
  }),
);

// GET /missing-details/review?kind= | ?record_id=: every value offered, a row
// per record, each with its site.
// AI-REACH: action core-scan:missing-details
productFactsRouter.get(
  "/missing-details/review",
  asyncHandler(async (req, res) => {
    const q = z
      .object({ kind: z.string().min(1).max(200).optional(), record_id: z.string().uuid().optional() })
      .refine((b) => !!b.kind !== !!b.record_id, { message: "kind or record_id" })
      .safeParse(req.query);
    if (!q.success) return badBody(res, q.error);
    res.json(await reviewOffers(asker(req), q.data.record_id ? { recordIds: [q.data.record_id] } : { kind: q.data.kind! }));
  }),
);
