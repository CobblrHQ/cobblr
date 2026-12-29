// accounting:enter-bill: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:enter-bill",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["enter the gas bill, 240 due on the 30th", "enter bill 4411 for the powder that came in"],
  label: "Enter a vendor bill",
  description: "Enter a bill from a vendor. Each of `lines` is { account, amount, description? }, or { receipt, qty?, amount } for goods that arrived (ids from accounting:read-payables, what: receipts). A bill that differs from the order or from what arrived is refused with what differs; accept_differences: true posts it as it is, only once a person said so.",
  icon: "file-text",
  scope: "workspace",
  invokeHandler: "accounting.enter-bill",
  userInvokable: false,
  argsSchema: {
    number: { label: "The number printed on the bill", type: "text", required: true },
    lines: { label: "The lines", type: "json", required: true },
    vendor: { label: "The vendor by name or key; left out, it is the arrivals' vendor", type: "text" },
    date: { label: "The day on the bill, defaults to today", type: "text" },
    due_on: { label: "The day it is due", type: "text" },
    currency: { label: "Its currency, defaults to the workspace's", type: "text" },
    rate: { label: "What one unit of that currency is worth in the workspace's own", type: "number" },
    memo: { label: "A note", type: "text" },
    accept_differences: { label: "A person checked what differs and wants it posted", type: "boolean" },
  },
};

export default action;
