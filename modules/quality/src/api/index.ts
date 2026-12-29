// quality router. Mounted at /api/v1/orgs/:slug/modules/quality/.
// Registers its resolvers, its actions and its holds at load time.

import { registerStockCostSweep } from "../stock-cost.js";
import { Router } from "express";
import { platform } from "@cobblr/platform-contract";
import { blocksFor } from "../holds.js";
import { certificatesRouter, templatesRouter } from "./certificates.js";
import { registerCloseNcrAction } from "./close-ncr-action.js";
import { registerDisposeNcrAction } from "./dispose-ncr-action.js";
import { registerIssueCertificateAction } from "./issue-certificate-action.js";
import { registerOpenNcrAction } from "./open-ncr-action.js";
import { registerPlaceHoldAction } from "./place-hold-action.js";
import { plansRouter } from "./plans.js";
import { recordsRouter } from "./records.js";
import { registerRecordInspectionAction } from "./record-inspection-action.js";
import { registerReleaseHoldAction } from "./release-hold-action.js";
import { registerQualityResolvers } from "./resolvers.js";
import { registerVoidCertificateAction } from "./void-certificate-action.js";

registerStockCostSweep();
registerQualityResolvers();
registerRecordInspectionAction();
registerPlaceHoldAction();
registerOpenNcrAction();
registerReleaseHoldAction();
registerDisposeNcrAction();
registerCloseNcrAction();
registerIssueCertificateAction();
registerVoidCertificateAction();
platform().blocks.registerSource("quality:holds", blocksFor, { module: "quality" });

const router = Router({ mergeParams: true });
router.use("/plans", plansRouter);
router.use("/certificates", certificatesRouter);
router.use("/certificate-templates", templatesRouter);
router.use("/", recordsRouter);

export default router;
