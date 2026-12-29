import { registerCostActions } from "./cost-actions.js";
// The shop-floor actions, one file each.
import { registerCreateJobAction } from "./create-job-action.js";
import { registerTakeBackJobAction } from "./take-back-job-action.js";
import { registerReleaseJobAction } from "./release-job-action.js";
import { registerStartOperationAction } from "./start-operation-action.js";
import { registerStopWorkerTimersAction } from "./stop-worker-timers-action.js";
import { registerPauseOperationAction } from "./pause-operation-action.js";
import { registerReportOperationAction } from "./report-operation-action.js";
import { registerTakeBackReportAction } from "./take-back-report-action.js";
import { registerChangeOperationAction } from "./change-operation-action.js";
import { registerHoldOperationAction } from "./hold-operation-action.js";
import { registerReleaseOperationHoldAction } from "./release-operation-hold-action.js";
import { registerSplitJobAction } from "./split-job-action.js";
import { registerCloseJobShortAction } from "./close-job-short-action.js";
import { registerSetFloorRulesAction } from "./set-floor-rules-action.js";
import { registerFloorQueueAction } from "./floor-queue-action.js";
import { registerRunningStepsAction } from "./running-steps-action.js";
import { registerPrintTravelerAction } from "./print-traveler-action.js";
import { registerReadJobAction } from "./read-job-action.js";

import { registerEstimateMarkupAction } from "./estimate-markup-action.js";

import { registerSetEstimateMarkupAction } from "./set-estimate-markup-action.js";

export function registerJobActions(): void {
  registerCostActions();
  registerEstimateMarkupAction();
  registerSetEstimateMarkupAction();
  registerCreateJobAction();
  registerTakeBackJobAction();
  registerReleaseJobAction();
  registerStartOperationAction();
  registerPauseOperationAction();
  registerStopWorkerTimersAction();
  registerReportOperationAction();
  registerTakeBackReportAction();
  registerChangeOperationAction();
  registerHoldOperationAction();
  registerReleaseOperationHoldAction();
  registerSplitJobAction();
  registerCloseJobShortAction();
  registerSetFloorRulesAction();
  registerFloorQueueAction();
  registerRunningStepsAction();
  registerPrintTravelerAction();
  registerReadJobAction();
}
