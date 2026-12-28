// workforce:save-pay-code, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { savePayCode } from "./setup.js";

export function registerSavePayCodeAction(): void {
  registerOperation("workforce.save-pay-code", (db, _orgId, args) => savePayCode(db, args));
}
