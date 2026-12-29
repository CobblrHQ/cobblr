// accounting:read-open-items: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:read-open-items",
  changes: "records",
  effect: "none",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["who owes us money", "what bills are overdue", "show me the statement for Acme"],
  label: "Read what is owed",
  description: "Read what customers owe (side receivable) or what is owed to vendors (side payable). `what` is aging (how late, per customer or vendor), items (the open ones with their ids) or statement (one `party`, `from` and `to`). Changes nothing.",
  icon: "file-text",
  scope: "workspace",
  invokeHandler: "accounting.read-open-items",
  userInvokable: false,
  argsSchema: {
    side: { label: "receivable or payable", type: "text", required: true },
    what: { label: "aging, items or statement", type: "text", required: true },
    party: { label: "A key from the aging, for items or a statement", type: "text" },
    q: { label: "Find items by name or number", type: "text" },
    from: { label: "A statement from (YYYY-MM-DD)", type: "text" },
    to: { label: "Up to, or as of (YYYY-MM-DD)", type: "text" },
  },
};

export default action;
