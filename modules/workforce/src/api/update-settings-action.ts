// workforce:update-settings, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { updateSettings } from "./setup.js";

export function registerUpdateSettingsAction(): void {
  registerOperation("workforce.update-settings", (db, _orgId, args) => updateSettings(db, args));
}
