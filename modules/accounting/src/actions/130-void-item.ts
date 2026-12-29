// accounting:void-item: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:void-item",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["that check bounced, void the payment", "void bill 4411, it was entered twice"],
  label: "Void an item",
  description: "Take an invoice, bill, credit, payment or refund back: its entry is reversed and it stays listed as void. unapply: true also takes back what it was matched with. A downloaded ACH payment requires bank_cancelled: true after confirming cancellation with the bank. It cannot be brought back; record it again instead.",
  icon: "trash-2",
  scope: "workspace",
  invokeHandler: "accounting.void-item",
  userInvokable: false,
  argsSchema: {
    item: { label: "The item's id", type: "text", required: true },
    match_ids: { label: "Matches made by the payment being undone", type: "json" },
    unapply: { label: "Also take back what it is matched with", type: "boolean" },
    bank_cancelled: { label: "I confirmed the bank cancelled this payment", type: "boolean" },
    reason: { label: "Why", type: "text" },
  },
};

export default action;
