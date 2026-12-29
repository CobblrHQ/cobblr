// accounting:set-period: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:set-period",
  changes: "workspace",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["close the books for March", "reopen February", "lock last year"],
  label: "Close, reopen or lock a period",
  description: "Set a period to closed (nothing can be posted into it), open again, or locked. Only a closed period can be locked, and a lock can never be undone.",
  icon: "lock",
  scope: "workspace",
  invokeHandler: "accounting.set-period",
  userInvokable: false,
  argsSchema: {
    period: { label: "The period's name or id", type: "text", required: true },
    status: { label: "open, closed or locked", type: "text", required: true },
  },
};

export default action;
