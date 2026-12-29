// accounting:refund-credit: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:refund-credit",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["pay back the credit Acme has with us", "the vendor refunded our overpayment"],
  label: "Refund a credit",
  description: "Record money given back for a credit or an overpayment that is not used up: out to a customer, or in from a vendor. It records money that moved; it moves none.",
  icon: "undo",
  scope: "workspace",
  invokeHandler: "accounting.refund-credit",
  userInvokable: false,
  argsSchema: {
    item: { label: "The credit's or payment's id", type: "text", required: true },
    amount: { label: "How much, defaults to all that is left", type: "number" },
    date: { label: "The day, defaults to today", type: "text" },
    method: { label: "How it was paid back", type: "text" },
    reference: { label: "Check number or reference", type: "text" },
    account: { label: "The bank or cash account, defaults to checking", type: "text" },
  },
};

export default action;
