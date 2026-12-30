// What a Bambu model can measure, by its serial (#10065).
import type { DeviceTemps } from "../../../drivers/types.js";
import { hasNoChamberSensor } from "./bambu-report.js";

/** A reading with the values of sensors this model does not have taken out. */
export function measuredTemps<T extends DeviceTemps | null | undefined>(serial: string, temps: T): T {
  if (!temps?.chamber || !hasNoChamberSensor(serial)) return temps;
  const { chamber: _absent, ...rest } = temps;
  return rest as T;
}
