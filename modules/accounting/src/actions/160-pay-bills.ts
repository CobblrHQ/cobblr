// accounting:pay-bills: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:pay-bills",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["pay the bills due this week by check", "make an ACH run for these three bills"],
  label: "Make a payment run",
  description: "Pay chosen bills from one bank account: one payment per vendor, posted now. method check gives each a check number to print; method ach makes a file to upload to the bank. It moves no money by itself. `bills` is a list of { id, amount? }, `bank` an id, both from accounting:read-payables.",
  icon: "banknote",
  scope: "workspace",
  invokeHandler: "accounting.pay-bills",
  userInvokable: false,
  argsSchema: {
    bank: { label: "The bank account's id", type: "text", required: true },
    method: { label: "check or ach", type: "text", required: true },
    bills: { label: "The bills: a list of { id, amount? }", type: "json", required: true },
    date: { label: "The day on the checks or the ACH day, today or later", type: "text" },
  },
};

export default action;
