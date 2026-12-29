// accounting:read-payables: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:read-payables",
  changes: "records",
  effect: "none",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["what arrived that we have no bill for", "which bills are due by Friday", "which checks did we write this month"],
  label: "Read bills, arrivals and checks",
  description: "Read `what`: due (bills due by the day `to`), receipts (goods that arrived and are not billed), banks (accounts that pay, never their full number), runs or checks (from, to). Changes nothing.",
  icon: "file-text",
  scope: "workspace",
  invokeHandler: "accounting.read-payables",
  userInvokable: false,
  argsSchema: {
    what: { label: "due, receipts, banks, runs or checks", type: "text", required: true },
    from: { label: "From (YYYY-MM-DD)", type: "text" },
    to: { label: "To, or due by (YYYY-MM-DD)", type: "text" },
  },
};

export default action;
