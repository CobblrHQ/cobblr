// workforce:remove-crew, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { removeCrew } from "./setup.js";

export function registerRemoveCrewAction(): void {
  registerOperation("workforce.remove-crew", (db, _orgId, args) => removeCrew(db, args));
}
