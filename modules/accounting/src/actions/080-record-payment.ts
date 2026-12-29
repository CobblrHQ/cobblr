// accounting:record-payment: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:record-payment",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["Acme paid 500 by check", "we paid the powder supplier 1200 from checking", "apply their payment to invoice INV-0012"],
  label: "Record a payment",
  description: "Record money a customer paid (side receivable) or a vendor was paid (side payable). Pass `items`, a list of { id, amount? } from accounting:read-open-items, to say what it pays; or `party` with a name or key, and oldest: true to pay the oldest open items first. What is left over stays on account. It records money that moved; it moves none.",
  icon: "banknote",
  scope: "workspace",
  invokeHandler: "accounting.record-payment",
  userInvokable: false,
  argsSchema: {
    request_id: { label: "Persistent UUID for this payment; reuse on retry with the same inputs", type: "text", required: true },
    side: { label: "receivable (a customer paid) or payable (a vendor was paid)", type: "text", required: true },
    amount: { label: "How much was paid in all", type: "number", required: true },
    items: { label: "What it pays: a list of { id, amount? }", type: "json" },
    party: { label: "Who paid or was paid, when it is on account", type: "text" },
    oldest: { label: "Put what is left on the oldest open items", type: "boolean" },
    date: { label: "The day it was paid (YYYY-MM-DD), defaults to today", type: "text" },
    method: { label: "How: check, card, cash, transfer", type: "text" },
    reference: { label: "Check number or reference", type: "text" },
    account: { label: "The bank or cash account, defaults to checking", type: "text" },
    currency: { label: "Its currency when it is on account", type: "text" },
    rate: { label: "What one unit of that currency is worth in the workspace's own", type: "number" },
  },
};

export default action;
