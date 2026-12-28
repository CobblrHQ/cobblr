// workforce:remove-skill, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { removeSkill } from "./workers.js";

export function registerRemoveSkillAction(): void {
  registerOperation("workforce.remove-skill", (db, _orgId, args) => removeSkill(db, args));
}
