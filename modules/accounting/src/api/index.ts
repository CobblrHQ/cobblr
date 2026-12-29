// accounting router. Mounted at /api/v1/orgs/:slug/modules/accounting/.
import { Router } from "express";
import { accountsRouter } from "./accounts.js";
import { booksRouter } from "./books.js";
import { registerAccountingResolvers } from "./resolvers.js";
import { registerLedgerActions } from "./action-handlers.js";
import { openItemsRouter } from "./open-items.js";
import { registerOpenItemActions } from "./open-action-handlers.js";
import { payablesRouter } from "./payables.js";
import { registerPayablesActions } from "./payables-action-handlers.js";
import { registerOrderMoney } from "../order-money.js";
import { registerReceipts } from "../receipts.js";
import { registerQualityCosts } from "../quality-costs.js";
import { registerJobCosts } from "../job-costs.js";
import { openingRouter, registerOpeningAction } from "./opening.js";

import { registerKeptEventsSweep } from "../kept-events.js";

registerKeptEventsSweep();
registerAccountingResolvers();
registerLedgerActions();
registerOpenItemActions();
registerPayablesActions();
registerOrderMoney();
registerReceipts();
registerJobCosts();
registerQualityCosts();
registerOpeningAction();

const router = Router({ mergeParams: true });
router.use("/", accountsRouter);
router.use("/", booksRouter);
router.use("/", openItemsRouter);
router.use("/", payablesRouter);
router.use("/", openingRouter);

export default router;
