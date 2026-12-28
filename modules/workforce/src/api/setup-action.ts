// workforce:setup, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { setupOf } from "./setup.js";
import { done } from "./shared.js";

export function registerSetupAction(): void {
  registerOperation("workforce.setup", async (db) => done(await setupOf(db)));
}
