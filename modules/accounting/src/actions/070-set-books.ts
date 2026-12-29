// accounting:set-books: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:set-books",
  changes: "workspace",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["we keep our books in QuickBooks", "keep the books in Cobblr"],
  label: "Say where the books are kept",
  description: "Say whether the books are kept in cobblr or elsewhere. Elsewhere turns all posting off; what was already posted stays readable. `starts_on` is the day the books start: invoices and payments from before it belong in the opening balances and are not posted.",
  icon: "settings",
  scope: "workspace",
  invokeHandler: "accounting.set-books",
  userInvokable: false,
  argsSchema: {
    books: { label: "cobblr or elsewhere", type: "text" },
    starts_on: { label: "The day the books start (YYYY-MM-DD)", type: "text" },
  },
};

export default action;
