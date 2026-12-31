// core-scan:restore-missing-details: one action, one file (#7382). module.ts finds every file in this
// directory, in name order, so adding an action touches no shared file.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // NO-PHRASING: the way back for fill-missing-details and leave-missing-details, run only from Undo
  group: "more",
  id: "core-scan:restore-missing-details",
  changes: "records",
  runBy: "member",
  label: "Put missing details back",
  description:
    "Undo of fill-missing-details and leave-missing-details: empties each filled field that still holds the value it was given, keeps any changed since, and offers the values again. Args: { filled } or { left }.",
  scope: "workspace",
  invokeHandler: "core-scan.restore-missing-details",
  userInvokable: false,
  internal: true,
  argsSchema: {
    filled: { label: "What the run filled", type: "json" },
    left: { label: "What was turned down", type: "json" },
  },
};

export default action;
