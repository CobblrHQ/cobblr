import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import { type WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  module: "digifab",
  name: "read_fabrication_floor", description: "Machine queues, stock, batch layouts, restock, and not_on_floor: printer records that look networked but are linked to no device. Each Bambu connection in `connections` also carries `sign_in_expired` (its stored sign-in was refused: the fix is digifab:sign-in-to-bambu-again) and `unlinked_devices` (printers its account lists that no machine record is linked to: link one with digifab:link-device); `summary` counts both. Each printer carries `camera_finding` (found, none, or `via_bridge`) and `camera_watch` (watched or why not, detector); the floor's `camera_watch.prompt.pending` is a question to answer with digifab:answer-camera-watch (switch one printer: digifab:set-camera-watch; look again: digifab:find-camera).", mode: "read",
  paging: { by: "one-call", why: "Complete current floor state, not job history." }, params: {},
  execute: async api => {
    const [floor, fleet] = await Promise.all([api.request("GET", "/modules/digifab/floor"), api.request("GET", "/modules/digifab/fleet")]);
    for (const response of [floor, fleet]) if (response.status >= 400) return toolFail(apiErrorMessage(response, "Could not read the floor"));
    return toolOk({ ...floor.body, ...fleet.body });
  },
};

export default tool;
