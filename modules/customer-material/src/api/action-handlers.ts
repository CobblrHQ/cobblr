// The same functions the routes call, for the assistant, a wire and another module.

import { registerReceiveAction } from "./receive-action.js";
import { registerWhatsHereAction } from "./whats-here-action.js";
import { registerSetLineAction } from "./set-line-action.js";
import { registerReportWorkAction } from "./report-work-action.js";
import { registerUndoWorkAction } from "./undo-work-action.js";
import { registerReturnPartsAction } from "./return-parts-action.js";
import { registerInvoiceServiceAction } from "./invoice-service-action.js";

let registered = false;

export function registerActionHandlers(): void {
  if (registered) return;
  registered = true;
  registerReceiveAction();
  registerWhatsHereAction();
  registerSetLineAction();
  registerReportWorkAction();
  registerUndoWorkAction();
  registerReturnPartsAction();
  registerInvoiceServiceAction();
}
