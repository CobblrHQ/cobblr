// accounting:void-check: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:void-check",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["check 1042 jammed, print it again", "stop check 1042, it got lost"],
  label: "Void a check",
  description: "Void one check for good. reprint: true keeps the payment and gives it the next number; without it the payment is void too and its bills are open again.",
  icon: "trash-2",
  scope: "workspace",
  invokeHandler: "accounting.void-check",
  userInvokable: false,
  argsSchema: {
    check: { label: "The check's id, from accounting:read-payables", type: "text", required: true },
    reprint: { label: "Keep the payment and use a new number", type: "boolean" },
    reason: { label: "Why", type: "text" },
  },
};

export default action;
