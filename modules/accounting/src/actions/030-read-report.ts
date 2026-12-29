// accounting:read-report: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:read-report",
  changes: "records",
  effect: "none",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["how much did we make this quarter", "show me the trial balance", "do the books agree with what customers owe"],
  label: "Read a financial report",
  description: "Read the trial-balance, profit-and-loss or balance-sheet from the posted entries, or agreement: do the books agree with the stock value, what customers owe and what arrived from suppliers, naming each difference and its records. `to` is the day it stands at (default today), `from` the start of a profit and loss (default 1 January). Changes nothing.",
  icon: "file-text",
  scope: "workspace",
  invokeHandler: "accounting.read-report",
  userInvokable: false,
  argsSchema: {
    report: { label: "trial-balance, profit-and-loss, balance-sheet or agreement", type: "text", required: true },
    from: { label: "From (YYYY-MM-DD)", type: "text" },
    to: { label: "To, or as of (YYYY-MM-DD)", type: "text" },
  },
};

export default action;
