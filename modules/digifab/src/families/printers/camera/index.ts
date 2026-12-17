// The camera feed, the first two readers (the failure watch, the print-update rules), the camera finding and
// the sweep that starts them, registered at boot. The timelapse (#9911) registers its own reader here.
import { failureReader } from "../failure-detect.js";
import { printUpdateReader } from "../print-rules.js";
import { feedPorts } from "./feed-wiring.js";
import { registerCameraFeed, registerCameraReader } from "./camera-feed.js";
import { registerCameraSweep } from "./camera-sweep.js";

let done = false;
export function registerCameraFeedAndReaders(): void {
  if (done) return;
  done = true;
  registerCameraReader(failureReader());
  registerCameraReader(printUpdateReader());
  registerCameraFeed(async () => feedPorts);
  registerCameraSweep();
}
