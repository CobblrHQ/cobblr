// workforce:correct-clock, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { correctClock } from "./clock.js";

export function registerCorrectClockAction(): void {
  registerOperation("workforce.correct-clock", (db, orgId, args, actor) => correctClock(db, orgId, args, actor));
}
