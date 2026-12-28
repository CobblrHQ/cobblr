// workforce:add-skill, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { addSkill } from "./workers.js";

export function registerAddSkillAction(): void {
  registerOperation("workforce.add-skill", (db, _orgId, args) => addSkill(db, args));
}
