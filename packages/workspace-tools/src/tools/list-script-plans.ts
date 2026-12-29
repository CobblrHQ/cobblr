import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import type { WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  name: "list_script_plans",
  description: "Read your recent script plans, including plans waiting for your approval and saved outcomes.",
  mode: "read",
  sentWhen: "scripts",
  module: "core-ai",
  paging: { by: "one-call", why: "summary of the 100 most recent plans; older plans are omitted" },
  params: {},
  async execute(api) {
    const r = await api.request("GET", `/modules/core-ai/plans`);
    return r.status >= 400 ? toolFail(apiErrorMessage(r, "The plan could not be read or answered.")) : toolOk(r.body);
  },
};
export default tool;
