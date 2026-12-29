// accounting:reverse-entry: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:reverse-entry",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["reverse entry 42", "that entry was wrong, take it back"],
  label: "Reverse a journal entry",
  description: "Correct a posted entry: posts the same lines on the other side, dated today or on `date`. An entry is reversed once, and a reversal is not reversed.",
  icon: "undo",
  scope: "workspace",
  invokeHandler: "accounting.reverse-entry",
  userInvokable: false,
  argsSchema: {
    entry_id: { label: "The entry's id", type: "text", required: true },
    date: { label: "The day the reversal counts on, defaults to today", type: "text" },
    memo: { label: "Why", type: "text" },
  },
};

export default action;
