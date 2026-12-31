import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import type { WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  // Four of its comparisons are about stock and need inventory, so the chat
  // carries it only where that is on. The page, the API and both MCP servers
  // offer it everywhere.
  module: "inventory",
  name: "check_numbers",
  description: "Do the numbers agree? Compares stock, purchases, builds, sales, files and automations with their saved history. notCompared is normal, not a fault; unfinished means it stopped. Owners and admins; changes nothing.",
  mode: "read",
  paging: { by: "one-call", why: "one report: each comparison's whole count and at most five linked examples" },
  params: {},
  execute: async (api) => {
    const result = await api.request("GET", "/number-checks/run");
    if (result.status >= 400) return toolFail(apiErrorMessage(result, "Could not check the numbers"));
    return toolOk(result.body);
  },
};

export default tool;
