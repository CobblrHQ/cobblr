// accounting:issue-credit: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:issue-credit",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["credit them 50 on invoice INV-0007", "the vendor gave us 30 back on that bill"],
  label: "Issue a credit",
  description: "Take an amount off one invoice (a credit note) or one bill (a vendor credit), tax included; its share of the tax comes off with it. It settles what is still open on that item, and the rest stays as a credit for them.",
  icon: "file-text",
  scope: "workspace",
  invokeHandler: "accounting.issue-credit",
  userInvokable: false,
  argsSchema: {
    item: { label: "The invoice's or bill's id", type: "text", required: true },
    amount: { label: "How much, tax included", type: "number", required: true },
    reason: { label: "Why", type: "text" },
    number: { label: "The vendor's credit number", type: "text" },
    date: { label: "The day it counts on, defaults to today", type: "text" },
  },
};

export default action;
