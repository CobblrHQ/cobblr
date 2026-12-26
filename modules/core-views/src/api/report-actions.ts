import { registerShareViewAction } from "./share-view-action.js";
import { registerScheduleViewAction } from "./schedule-view-action.js";
import { registerSendViewAction } from "./send-view-action.js";

export function registerReportActions(): void {
  registerShareViewAction();
  registerScheduleViewAction();
  registerSendViewAction();
}
