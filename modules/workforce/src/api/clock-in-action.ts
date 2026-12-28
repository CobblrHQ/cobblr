// workforce:clock-in, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { clockIn } from "./clock.js";

export function registerClockInAction(): void {
  registerOperation("workforce.clock-in", (db, orgId, args, actor) => clockIn(db, orgId, args, actor));
}
