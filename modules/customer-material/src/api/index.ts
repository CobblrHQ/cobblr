// customer-material router, mounted at /api/v1/orgs/:slug/modules/customer-material/.
// Registers the resolvers and action handlers at load.

import { Router } from "express";
import { registerActionHandlers } from "./action-handlers.js";
import { registerResolvers } from "./resolvers.js";
import { receiptsRouter } from "./receipts.js";

registerResolvers();
registerActionHandlers();

const router = Router({ mergeParams: true });
router.use("/", receiptsRouter);

export default router;
