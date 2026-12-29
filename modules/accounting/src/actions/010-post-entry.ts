// accounting:post-entry: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:post-entry",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["post a journal entry for the rent", "debit utilities 240 and credit checking"],
  label: "Post a journal entry",
  description: "Post a balanced entry to the ledger: `memo` and `lines`, each { account, debit or credit, memo? } where account is a number, a name or an id. Debits and credits must be equal. A posted entry never changes; a mistake is corrected with accounting:reverse-entry.",
  icon: "plus",
  scope: "workspace",
  invokeHandler: "accounting.post-entry",
  userInvokable: false,
  argsSchema: {
    memo: { label: "What it is for", type: "text", required: true },
    lines: { label: "The lines: account, debit or credit, memo", type: "json", required: true },
    date: { label: "The day it counts on (YYYY-MM-DD), defaults to today", type: "text" },
    currency: { label: "Its currency (ISO code), defaults to the workspace's", type: "text" },
    rate: { label: "What one unit of that currency is worth in the workspace's own", type: "number" },
  },
};

export default action;
