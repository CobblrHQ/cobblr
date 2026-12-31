// core-scan:fill-missing-details: one action, one file (#7382). module.ts finds every file in this
// directory, in name order, so adding an action touches no shared file.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  group: "organise",
  // UI-SCREEN: /instances/:name, "Fill them" in the review the list and the record's page open
  id: "core-scan:fill-missing-details",
  changes: "records",
  runBy: "member",
  undoable: true,
  examples: ["fill them", "fill in the missing details on my wines", "fill in what you found for this bottle"],
  label: "Fill in missing details",
  description:
    "Fill the empty product details core-scan:missing-details lists, each stamped with its site. Never a field that holds a value or that a person cleared. Pass kind for one list, record_ids for named records, or details to fill only some values. At most 200 records in one run; the answer says when more are left. One Undo empties what was filled and keeps anything changed since.",
  scope: "workspace",
  invokeHandler: "core-scan.fill-missing-details",
  userInvokable: true,
  argsSchema: {
    kind: { label: "Only this list, by its kind (wine:item)", type: "text" },
    record_ids: { label: "Only these records, by id", type: "list" },
    details: { label: "Only these values: a list of { record_id, field, value }, as core-scan:missing-details gave them", type: "json" },
  },
};

export default action;
