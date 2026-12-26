// Default-exported Router. Mounted at
//   /api/v1/orgs/:slug/modules/core-views/
// with requireAuth + withTenant already applied by the platform.

import { Router } from "express";
import { viewsRouter } from "./views.js";
import { registerViewsHandlers } from "./handlers.js";
import { registerUnreadableViewNamesHeal } from "./heal-unreadable-view-names.js";
import { registerWireViewReader } from "./saved-view-reader.js";
import { registerEditViewAction } from "./edit-view-action.js";
import { registerRestoreViewAction } from "./restore-view-action.js";
import { registerResetViewAction } from "./reset-view-action.js";
import { reportRouter } from "./report-routes.js";
import { registerReportActions } from "./report-actions.js";

registerResetViewAction();
registerUnreadableViewNamesHeal();

registerEditViewAction();
registerRestoreViewAction();
registerReportActions();

// The workspace-scoped action's handler, so "make me a board of my open tasks"
// is reachable through invoke_action and not only through this router.
registerViewsHandlers();
// A wire narrowed to "the records this view shows" reads the view through
// the contract (saved-view-reader.ts, #6070).
registerWireViewReader();

const router = Router({ mergeParams: true });

router.use("/views", reportRouter);
router.use("/views", viewsRouter);

export default router;
