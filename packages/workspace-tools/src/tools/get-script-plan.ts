import { z } from "zod";
import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import type { WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  name: "get_script_plan",
  description: "Read a script plan in full before approving it, with its saved results.",
  mode: "read",
  sentWhen: "scripts",
  module: "core-ai",
  paging: { by: "one-call", why: "one saved plan with its full proposal and results" },
  params: { plan: z.string().uuid().describe("The script plan id") },
  async execute(api, args) {
    const r = await api.request("GET", `/modules/core-ai/plans/${encodeURIComponent(String(args.plan))}`);
    return r.status >= 400 ? toolFail(apiErrorMessage(r, "The plan could not be read or answered.")) : toolOk(r.body);
  },
};
export default tool;
