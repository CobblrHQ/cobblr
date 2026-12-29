// accounting:import-opening: one action, one file (#7382); module.ts finds it here.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  // UI-SCREEN: /accounting
  group: "more",
  id: "accounting:import-opening",
  changes: "records",
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  runBy: "admin",
  examples: ["bring in our opening balances from the old system", "load the open invoices we had before we switched"],
  label: "Bring in opening balances",
  description: "Start the books from another program: its trial balance and the invoices and bills still open, as of the day before the books start (accounting:set-books, starts_on). Run it with check: true first and read back `problems`, `differs` and where each account goes (`accounts`; one marked ask needs `into`, an account of the chart or the word new, or a `type`). The receivable and payable accounts are not posted from the trial balance: their open items have to add up to it. accept_differences: true posts what doesn't tie, only once a person said so.",
  icon: "file-input",
  scope: "workspace",
  invokeHandler: "accounting.import-opening",
  userInvokable: false,
  argsSchema: {
    trial_balance: { label: "Rows of { account (number or name), debit or credit, name?, type?, into? }", type: "json" },
    receivable: { label: "Open invoices: { party, number, date, due_on?, amount, currency? }; a negative amount is a credit", type: "json" },
    payable: { label: "Open bills, in the same shape", type: "json" },
    check: { label: "Only say what it would do", type: "boolean" },
    accept_differences: { label: "A person read what doesn't tie and wants it posted", type: "boolean" },
  },
};

export default action;
