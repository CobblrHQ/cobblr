// "Which customer?" The answer to a typed name that more than one customer on
// file has, or that one of them may have. Every form that types a customer's
// name shows the same two ways on: choose the one it is, or add a new one.
import { customerTellsApart, type CustomerChoice } from "@cobblr/platform-contract/customer-choice";

export function WhichCustomer({ message, choices, busy = false, onChoose, onNew }: {
  /** The server's own sentence. */
  message: string;
  choices: CustomerChoice[];
  busy?: boolean;
  onChoose: (customer: CustomerChoice) => void;
  onNew: () => void;
}) {
  const row = "min-h-[44px] w-full rounded border border-line px-3 py-2 text-left text-sm text-content hover:bg-subtle disabled:opacity-50 dark:border-slate-700 dark:text-mortar-100 dark:hover:bg-slate-800";
  return (
    <div role="alert" data-testid="which-customer" className="space-y-2 rounded border border-line p-3 dark:border-slate-700">
      <p className="text-sm text-content dark:text-mortar-100">{choices.length > 1 ? "More than one customer has this name. Which one is it?" : message}</p>
      <ul className="max-h-64 space-y-1 overflow-auto">
        {choices.map((c) => (
          <li key={c.id}>
            <button type="button" disabled={busy} onClick={() => onChoose(c)} className={row}>
              <span className="font-medium">{c.name}</span>
              <span className="block break-words text-xs text-muted">{customerTellsApart(c)}</span>
            </button>
          </li>
        ))}
      </ul>
      <button type="button" disabled={busy} onClick={onNew} className={row}>Add as a new customer</button>
    </div>
  );
}
