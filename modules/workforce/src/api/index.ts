// workforce api. Registers entity resolvers and action handlers at load time.
import { registerWorkforceActions } from "./actions.js";
import { registerWorkforceResolvers } from "./resolvers.js";
import { router } from "./router.js";

registerWorkforceActions();
registerWorkforceResolvers();

export default router;
