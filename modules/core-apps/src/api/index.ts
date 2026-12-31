// Default-exported Router. Mounted at
//   /api/v1/orgs/:slug/modules/core-apps/
// with requireAuth + withTenant already applied by the platform.

import { Router } from "express";
import { appsRouter } from "./apps.js";
import { sourcesRouter } from "./sources.js";
import { registerAppActions } from "./app-actions.js";
import { registerScreenReader } from "./screen-reads.js";

// The assistant's way to author, read, check and remove apps, and its Undo.
registerAppActions();
// What an app reads, for a wall screen paired to it (#10295).
registerScreenReader();

const router = Router({ mergeParams: true });

router.use("/apps", appsRouter);
router.use("/sources", sourcesRouter);

export default router;
