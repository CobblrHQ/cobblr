// Prints one record on the shop's own form (Configuration, Ways of working).
// The page is drawn in a frame that runs no script and handed to the browser's
// print dialog, which also saves it as a PDF.
import { useState } from "react";
import { usePlatformWeb } from "./context";
import { errorSentence } from "./MutationError";
import { useToast } from "./ToastContext";
import { headerButton } from "./CollectionHeader";

export function printHtmlPage(html: string): void {
  const frame = document.createElement("iframe");
  // A browser that never says it has printed leaves one frame, not one per press.
  document.querySelectorAll("iframe[data-print-page]").forEach((f) => f.remove());
  frame.setAttribute("data-print-page", "");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  frame.onload = () => {
    frame.contentWindow?.addEventListener("afterprint", () => frame.remove());
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
  };
  frame.srcdoc = html;
  document.body.appendChild(frame);
}

export function PrintFormButton({ formId, recordId, label, className }: { formId: string; recordId: string; label: string; className?: string }) {
  const { api, orgSlug } = usePlatformWeb();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!api.printFormPage) return null;
  return (
    <button
      type="button"
      className={className ?? headerButton()}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          printHtmlPage((await api.printFormPage!(orgSlug, formId, recordId)).html);
        } catch (e) {
          toast.error(errorSentence(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      {label}
    </button>
  );
}
