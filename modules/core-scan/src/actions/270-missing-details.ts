// core-scan:missing-details: one action, one file (#7382). module.ts finds every file in this
// directory, in name order, so adding an action touches no shared file.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  group: "more",
  // UI-SCREEN: /instances/:name, the line above the rows and on a record's page reads the same through GET missing-details
  id: "core-scan:missing-details",
  changes: "records",
  effect: "none",
  runBy: "member",
  examples: ["what can you fill in?", "which of my wines have details missing that you know", "what is missing on this bottle"],
  label: "What can be filled in",
  description:
    "The empty product details Cobblr has found an answer for on records already filed: each record, field, value and the site it came from. Pass kind for one list or record_ids for named records; neither reads every list. Changes nothing; core-scan:fill-missing-details fills them.",
  scope: "workspace",
  invokeHandler: "core-scan.missing-details",
  userInvokable: false,
  argsSchema: {
    kind: { label: "Only this list, by its kind (wine:item)", type: "text" },
    record_ids: { label: "Only these records, by id", type: "list" },
  },
};

export default action;
