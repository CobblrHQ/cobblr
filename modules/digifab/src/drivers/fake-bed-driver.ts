// A printer driver whose "clear this bed" is a fake: it records that it was asked and answers what it was told to. No machine moves.
// What the real procedures (cooling, the removal moves, the camera check) will answer is the same shape, so Cobblr's side is
// built and tested against it before any printer has one.
import type { ClearBedRequest, ClearBedResult, MachineDriver } from "./types.js";

export class FakeBedDriver {
  readonly calls: { deviceId: string; req: ClearBedRequest }[] = [];
  clearBed?: MachineDriver["clearBed"];

  /** `null` is a printer with no removal procedure. */
  constructor(answer: ClearBedResult | null) {
    if (answer) this.clearBed = async (deviceId, req) => { this.calls.push({ deviceId, req }); return answer; };
  }
}
