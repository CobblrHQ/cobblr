// workforce:save-shift, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { saveShift } from "./setup.js";

export function registerSaveShiftAction(): void {
  registerOperation("workforce.save-shift", (db, _orgId, args) => saveShift(db, args));
}
