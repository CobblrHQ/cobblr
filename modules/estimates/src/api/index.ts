// estimates router. Mounted at /api/v1/orgs/:slug/modules/estimates/.
// Registers resolvers, action handlers and the order follower at load.

import { Router } from "express";
import { registerOrderFollower } from "../estimates.js";
import { registerMadeForLines } from "../made-for-lines.js";
import { registerAcceptEstimateAction } from "./accept-estimate-action.js";
import { registerCancelJobAction } from "./cancel-job-action.js";
import { registerCloseJobAction } from "./close-job-action.js";
import { registerCopyEstimateAction } from "./copy-estimate-action.js";
import { registerDeclineEstimateAction } from "./decline-estimate-action.js";
import { registerEstimateFromJobAction } from "./estimate-from-job-action.js";
import { registerJobProgressAction } from "./job-progress-action.js";
import { registerNewVersionAction } from "./new-version-action.js";
import { registerPlanJobAction } from "./plan-job-action.js";
import { registerPriceEstimateAction } from "./price-estimate-action.js";
import { registerQuoteEstimateAction } from "./quote-estimate-action.js";
import { registerReopenJobAction } from "./reopen-job-action.js";
import { registerWorkCentresAction } from "./work-centres-action.js";
import { estimatesRouter } from "./estimates.js";
import { jobsRouter } from "./jobs.js";
import { registerEstimatesResolvers } from "./resolvers.js";
import { workCentresRouter } from "./work-centres.js";

registerEstimatesResolvers();
registerWorkCentresAction();
registerPriceEstimateAction();
registerNewVersionAction();
registerCopyEstimateAction();
registerEstimateFromJobAction();
registerQuoteEstimateAction();
registerAcceptEstimateAction();
registerDeclineEstimateAction();
registerJobProgressAction();
registerPlanJobAction();
registerCloseJobAction();
registerReopenJobAction();
registerCancelJobAction();
registerOrderFollower();
registerMadeForLines();

const router = Router({ mergeParams: true });
router.use("/work-centres", workCentresRouter);
router.use("/estimates", estimatesRouter);
router.use("/jobs", jobsRouter);

export default router;
