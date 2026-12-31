// core-scan:leave-missing-details: one action, one file (#7382). module.ts finds every file in this
// directory, in name order, so adding an action touches no shared file.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  group: "organise",
  // UI-SCREEN: /instances/:name, "Not now" in the review the list and the record's page open
  id: "core-scan:leave-missing-details",
  changes: "records",
  runBy: "member",
  undoable: true,
  examples: ["not now, leave those empty", "stop offering to fill in my wines"],
  label: "Leave missing details empty",
  description:
    "Turn down values core-scan:missing-details lists: the same value is not offered for that field again, a different one later is. No record changes. Pass kind, record_ids or details, as for core-scan:fill-missing-details.",
  scope: "workspace",
  invokeHandler: "core-scan.leave-missing-details",
  userInvokable: true,
  argsSchema: {
    kind: { label: "Only this list, by its kind (wine:item)", type: "text" },
    record_ids: { label: "Only these records, by id", type: "list" },
    details: { label: "Only these values: a list of { record_id, field, value }, as core-scan:missing-details gave them", type: "json" },
  },
};

export default action;
