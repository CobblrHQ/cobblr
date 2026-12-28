// workforce:hours, the handler its manifest entry names.
import { registerOperation } from "./action-helper.js";
import { hoursReport } from "./report.js";

export function registerHoursAction(): void {
  registerOperation("workforce.hours", (db, orgId, args) => hoursReport(db, orgId, args));
}
