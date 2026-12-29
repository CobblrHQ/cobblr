// core-import router. Mounted at /api/v1/orgs/:slug/modules/core-import/
// (requireAuth + withTenant already applied by the platform). One source
// adapter per system; Homebox is first. Spreadsheets (any list a person
// keeps) come in through sheets.ts. The homebox POST paths are body-parsed
// at a higher limit than the 1mb default in api/src/server.ts (a whole
// inventory's CSV rides in one { csv } body).

import { Router } from "express";
import { cutoverRouter } from "./cutover.js";
import { homeboxRouter } from "./homebox-import.js";
import { sheetsRouter } from "./sheets.js";

const router = Router({ mergeParams: true });
router.use("/", homeboxRouter);
router.use("/", sheetsRouter);
router.use("/", cutoverRouter);

export default router;
