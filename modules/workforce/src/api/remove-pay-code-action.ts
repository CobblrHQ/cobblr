// workforce:remove-pay-code, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { removePayCode } from "./setup.js";

export function registerRemovePayCodeAction(): void {
  registerOperation("workforce.remove-pay-code", (db, _orgId, args) => removePayCode(db, args));
}
