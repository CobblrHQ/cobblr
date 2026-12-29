/** What one printer reading says to the saved print-update rules. */
export interface RuleTelemetry {
  deviceName: string;
  state: string | null; // printing/paused/completed/failed/idle
  prevState: string | null; // state before this update (transition detection)
  percent: number | null; // 0..100
  layer: number | null;
  total_layers: number | null;
  remaining_min: number | null;
  model: string | null;
  nozzle: number | null;
  bed: number | null;
  jobKey: string | null; // identifies the current print session
  lastKnownAt?: Date | null;
  observedAt?: Date;
  reason?: string | null; // why a failed print failed, when the printer says
}
