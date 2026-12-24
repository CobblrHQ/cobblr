import { AlertTriangle } from "lucide-react";

/** Why this scan was not filed, on its own card. The card's buttons below it
 *  are what works now. */
export function FilingFailed({ reason }: { reason: string }) {
  return (
    <p role="alert" data-testid="filing-failed" className="flex items-start gap-1.5 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">
      <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
      <span className="min-w-0">{reason}</span>
    </p>
  );
}
