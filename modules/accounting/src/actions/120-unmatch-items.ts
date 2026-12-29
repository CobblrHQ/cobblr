// accounting:unmatch-items: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:unmatch-items",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["take that payment off the invoice", "unapply the credit"],
  label: "Take a match back",
  description: "Undo a match between a payment or credit and what it settled. Both stay in the books, open again.",
  icon: "unlink",
  scope: "workspace",
  invokeHandler: "accounting.unmatch-items",
  userInvokable: false,
  argsSchema: {
    match: { label: "The match's id, from the item's detail", type: "text", required: true },
  },
};

export default action;
