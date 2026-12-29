// accounting:match-items: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:match-items",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["use their credit on invoice INV-0012", "apply the payment on account to that bill"],
  label: "Match a payment or credit",
  description: "Put a payment or a credit that is not used up on an invoice, a bill or a refund of the same customer or vendor.",
  icon: "link",
  scope: "workspace",
  invokeHandler: "accounting.match-items",
  userInvokable: false,
  argsSchema: {
    owed: { label: "Id of the invoice, bill or refund", type: "text", required: true },
    settles: { label: "Id of the payment or credit", type: "text", required: true },
    amount: { label: "How much, defaults to all that fits", type: "number" },
  },
};

export default action;
