// workforce:set-pin, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { setPin } from "./workers.js";

export function registerSetPinAction(): void {
  registerOperation("workforce.set-pin", (db, orgId, args, actor) => setPin(db, orgId, args, actor));
}
