// accounting:remove-period: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:remove-period",
  changes: "workspace",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["remove the March period", "delete that period, I set the wrong dates"],
  undoable: true,
  label: "Remove an accounting period",
  description: "Remove an open period. Its entries stay in the ledger. A closed or locked period is refused.",
  icon: "trash-2",
  scope: "workspace",
  invokeHandler: "accounting.remove-period",
  userInvokable: false,
  argsSchema: {
    period: { label: "The period's name or id", type: "text", required: true },
  },
};

export default action;
