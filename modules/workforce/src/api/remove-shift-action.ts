// workforce:remove-shift, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { removeShift } from "./setup.js";

export function registerRemoveShiftAction(): void {
  registerOperation("workforce.remove-shift", (db, _orgId, args) => removeShift(db, args));
}
