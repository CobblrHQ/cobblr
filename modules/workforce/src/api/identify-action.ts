// workforce:identify, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { identify } from "./workers.js";

export function registerIdentifyAction(): void {
  registerOperation("workforce.identify", (db, orgId, args, actor) => identify(db, orgId, args, actor.userId));
}
