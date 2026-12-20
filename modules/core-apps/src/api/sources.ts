// GET /sources — what an app in this workspace may read beyond records: the
// sources the kernel and each module declare (platform().appSources). The App
// Player reads it to draw a source block and to answer cobblr.floor() and its
// kin; the app editor reads it to offer a block per source. This module names
// no source of its own: one a module declares appears here with no change to it.

import { Router } from "express";
import { platform } from "@cobblr/platform-contract";
import { tenantContext } from "../db.js";
import { asyncHandler } from "./util.js";

export const sourcesRouter = Router({ mergeParams: true });

sourcesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    res.json({ items: await platform().appSources.list(tenantContext(req).org.id) });
  }),
);
