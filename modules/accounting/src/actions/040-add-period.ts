// accounting:add-period: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:add-period",
  changes: "workspace",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["set up March as an accounting period", "add a period for the third quarter"],
  undoable: true,
  label: "Add an accounting period",
  description: "Add a named stretch of days that can be closed once it is reported. Periods never overlap. Days in no period stay open.",
  icon: "calendar",
  scope: "workspace",
  invokeHandler: "accounting.add-period",
  userInvokable: false,
  argsSchema: {
    name: { label: "Name", type: "text", required: true },
    starts_on: { label: "First day (YYYY-MM-DD)", type: "text", required: true },
    ends_on: { label: "Last day (YYYY-MM-DD)", type: "text", required: true },
  },
};

export default action;
