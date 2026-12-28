// Every workforce action handler, one file each.
import { registerIdentifyAction } from "./identify-action.js";
import { registerCheckSkillAction } from "./check-skill-action.js";
import { registerSetPinAction } from "./set-pin-action.js";
import { registerAddSkillAction } from "./add-skill-action.js";
import { registerRemoveSkillAction } from "./remove-skill-action.js";
import { registerClockInAction } from "./clock-in-action.js";
import { registerClockOutAction } from "./clock-out-action.js";
import { registerCorrectClockAction } from "./correct-clock-action.js";
import { registerHoursAction } from "./hours-action.js";
import { registerSetupAction } from "./setup-action.js";
import { registerSaveCrewAction } from "./save-crew-action.js";
import { registerRemoveCrewAction } from "./remove-crew-action.js";
import { registerSaveShiftAction } from "./save-shift-action.js";
import { registerRemoveShiftAction } from "./remove-shift-action.js";
import { registerSavePayCodeAction } from "./save-pay-code-action.js";
import { registerRemovePayCodeAction } from "./remove-pay-code-action.js";
import { registerUpdateSettingsAction } from "./update-settings-action.js";
import { registerRecordOperationTimeAction } from "./record-operation-time-action.js";

let registered = false;

export function registerWorkforceActions(): void {
  if (registered) return;
  registered = true;
  registerIdentifyAction();
  registerCheckSkillAction();
  registerSetPinAction();
  registerAddSkillAction();
  registerRemoveSkillAction();
  registerClockInAction();
  registerClockOutAction();
  registerCorrectClockAction();
  registerHoursAction();
  registerSetupAction();
  registerSaveCrewAction();
  registerRemoveCrewAction();
  registerSaveShiftAction();
  registerRemoveShiftAction();
  registerSavePayCodeAction();
  registerRemovePayCodeAction();
  registerUpdateSettingsAction();
  registerRecordOperationTimeAction();
}
