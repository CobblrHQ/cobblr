// workforce:check-skill, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { checkSkill } from "./workers.js";

export function registerCheckSkillAction(): void {
  registerOperation("workforce.check-skill", (db, orgId, args) => checkSkill(db, orgId, args));
}
