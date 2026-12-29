import { z } from "zod";
import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import type { WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  name: "undo_script_plan",
  description: "Put back a whole script plan in reverse order. Newer changes are protected; retry skips changes already put back.",
  mode: "write",
  sentWhen: "scripts",
  module: "core-ai",
  params: { plan: z.string().uuid().describe("The script plan id") },
  async execute(api, args) {
    const r = await api.request("POST", `/modules/core-ai/plans/${encodeURIComponent(String(args.plan))}/undo`);
    if (r.status >= 400) return toolFail(apiErrorMessage(r, "The plan could not be put back."));
    if (r.body.ok === false) return { ...toolOk(r.body), ...toolFail("Part of the plan could not be put back. Read each result before retrying.") };
    return toolOk(r.body);
  },
};
export default tool;
