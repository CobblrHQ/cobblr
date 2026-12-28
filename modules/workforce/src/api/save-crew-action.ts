// workforce:save-crew, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { saveCrew } from "./setup.js";

export function registerSaveCrewAction(): void {
  registerOperation("workforce.save-crew", (db, _orgId, args) => saveCrew(db, args));
}
