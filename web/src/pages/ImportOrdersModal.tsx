// Filing a batch of past orders: a JSON or CSV file, previewed, then imported as
// one batch through the purchases:import-orders action (the same one the
// assistant runs, so the page and the assistant file an order identically).
// Orders already kept are skipped, so importing a file again changes nothing;
// an order that arrived long ago is a record only and adds no stock.

import { errorSentence, RecordFormModal, useRunAction, useSentWords, useToast } from "@cobblr/platform-web";
import { useState, type ChangeEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useActiveOrg } from "../auth/ActiveOrgContext";

interface Plan {
  vendor: string;
  order_number: string | null;
  ordered_at: string | null;
  lines: number;
  outcome: "new" | "already";
  adds_stock: boolean;
}
interface Answer {
  summary?: string;
  plan?: Plan[];
}

/** JSON when it opens like JSON, else a CSV. */
export function importArgs(text: string, dryRun: boolean): Record<string, unknown> {
  const t = text.trim();
  return /^[[{]/.test(t) ? { orders: t, dry_run: dryRun } : { csv: text, dry_run: dryRun };
}

export function ImportOrdersModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<Answer | null>(null);
  // PRESS-ARGS: the file or CSV is the only argument; the press is the Import button, and only after the dry-run preview the person read.
  const runAction = useRunAction();
  const sent = useSentWords(text);

  const run = useMutation({
    mutationFn: async (dryRun: boolean) => {
      sent.sending();
      return ((await runAction({ actionId: "purchases:import-orders", args: importArgs(text, dryRun) })) as { result?: Answer }).result ?? {};
    },
    onSuccess: (r, dryRun) => {
      if (dryRun) return setPreview(r);
      toast.success(r.summary ?? "Imported.");
      void qc.invalidateQueries({ queryKey: ["orders", activeSlug] });
      if (sent.landed()) {
        setText("");
        setPreview(null);
      }
      onClose();
    },
    onError: (e: unknown) => toast.error(errorSentence(e, "Couldn't import.")),
  });

  async function pick(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    setText(await f.text());
    setPreview(null);
  }

  const fresh = preview?.plan?.filter((p) => p.outcome === "new").length ?? 0;
  return (
    <RecordFormModal open={open} onClose={onClose} title="Import orders">
      <div className="space-y-3">
        <p className="text-sm text-muted dark:text-slate-400">
          Past invoices from a JSON file (a list of orders, each with its items) or a CSV with one row per line: vendor, order_number, ordered_at, arrived_at,
          description, qty, unit_cost. An order already here (same vendor and number) is skipped, and one that arrived more than 90 days ago is a record
          only: it adds nothing to your stock.
        </p>
        <input type="file" accept=".json,.csv,text/csv,application/json" onChange={pick} aria-label="Orders file" className="block w-full min-w-0 text-sm" />
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setPreview(null);
          }}
          rows={6}
          aria-label="Orders to import"
          placeholder="Or paste the JSON or CSV here"
          className="input w-full text-xs"
        />
        {preview && (
          <div className="rounded-lg border border-cobble-300/50 dark:border-cobble-700/50 p-3 space-y-2" role="status">
            <p className="text-sm font-medium">{preview.summary}</p>
            <ul className="max-h-48 overflow-auto text-xs space-y-1">
              {(preview.plan ?? []).map((p, i) => (
                <li key={i} className="flex justify-between gap-2">
                  <span className="truncate">{p.vendor} {p.order_number ?? p.ordered_at ?? ""}</span>
                  <span className="shrink-0 text-muted">{p.outcome === "already" ? "already here" : `${p.lines} lines, ${p.adds_stock ? "adds stock" : "record only"}`}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="px-3 py-1.5 rounded-md text-sm text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800" disabled={!text.trim() || run.isPending} onClick={() => run.mutate(true)}>Preview</button>
          <button type="button" className="px-3 py-1.5 rounded-md text-sm font-medium bg-cobble-600 hover:bg-cobble-700 text-white disabled:opacity-50" disabled={!preview || fresh === 0 || run.isPending} onClick={() => run.mutate(false)}>
            {fresh > 0 ? `Import ${fresh} order${fresh === 1 ? "" : "s"}` : "Import"}
          </button>
        </div>
      </div>
    </RecordFormModal>
  );
}
