// workforce:clock-out, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { clockOut } from "./clock.js";

export function registerClockOutAction(): void {
  registerOperation("workforce.clock-out", (db, orgId, args) => clockOut(db, orgId, args));
}
