// The camera feed, the first two readers (the failure watch, the print-update rules), the camera finding and
// the sweep that starts them, registered at boot. The timelapse (#9911) is the third reader.
import { failureReader } from "../failure-detect.js";
import { printUpdateReader } from "../print-rules.js";
import { feedPorts } from "./feed-wiring.js";
import { registerCameraFeed, registerCameraReader } from "./camera-feed.js";
import { registerCameraSweep } from "./camera-sweep.js";
import { registerTimelapse, timelapseReaderForFeed } from "../timelapse/timelapse-reader.js";

let done = false;
export function registerCameraFeedAndReaders(): void {
  if (done) return;
  done = true;
  registerCameraReader(failureReader());
  registerCameraReader(printUpdateReader());
  registerTimelapse();
  registerCameraReader(timelapseReaderForFeed());
  registerCameraFeed(async () => feedPorts);
  registerCameraSweep();
}
