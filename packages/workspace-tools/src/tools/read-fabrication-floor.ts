import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import { type WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  module: "digifab",
  name: "read_fabrication_floor", description: "Machine queues, `planned` (open print tasks from projects linked to a printer with prints-on, in the one order to print them, ready first: what to print next; each printer in the fleet carries its own), stock, batch layouts, restock, and not_on_floor: printer records that look networked but are linked to no device. Connections carry `sign_in_expired` and `unlinked_devices` (list_actions finds the sign-in and link fixes); printers carry `camera_finding` and `camera_watch`; a pending `camera_watch.prompt` is answered with digifab:answer-camera-watch.", mode: "read",
  paging: { by: "one-call", why: "Complete current floor state, not job history." }, params: {},
  execute: async api => {
    const [floor, fleet] = await Promise.all([api.request("GET", "/modules/digifab/floor"), api.request("GET", "/modules/digifab/fleet")]);
    for (const response of [floor, fleet]) if (response.status >= 400) return toolFail(apiErrorMessage(response, "Could not read the floor"));
    return toolOk({ ...floor.body, ...fleet.body });
  },
};

export default tool;
