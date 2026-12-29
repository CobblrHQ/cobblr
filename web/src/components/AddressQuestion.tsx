// The one question an account asks once its address has been confirmed and it
// was set up before that: were its password, tokens and connections yours?
// Only an answer dismisses it; only the sign-in that confirmed the address
// can press either button, any other session just reads it.

import { errorSentence, useToast } from "@cobblr/platform-web";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { api, setToken } from "../lib/api";

export function AddressQuestion({ sentence, canAnswer }: { sentence: string; canAnswer: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const answer = async (a: "keep" | "end") => {
    setBusy(true);
    try {
      const out = await api.answerAddressQuestion(a);
      if (out.token) setToken(out.token);
      await qc.invalidateQueries({ queryKey: ["address-question"] });
      toast.success(a === "keep" ? "Kept." : "Ended every other sign-in, token and connection.");
    } catch (e) {
      toast.error(errorSentence(e, "Could not answer that."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="alert" data-testid="address-question" className="px-3 py-2 text-xs bg-cobble-50 dark:bg-cobble-900/20 border-b border-cobble-200 dark:border-cobble-900/40 text-content dark:text-mortar-200 flex flex-wrap items-center gap-2">
      <ShieldAlert size={14} className="shrink-0 text-accent" />
      <span className="flex-1 min-w-[12rem]">{sentence}</span>
      {canAnswer ? (
        <span className="flex gap-2">
          <button type="button" disabled={busy} onClick={() => void answer("keep")} className="rounded border border-cobble-300 dark:border-cobble-800 px-2 py-1 font-medium hover:bg-cobble-100 dark:hover:bg-cobble-900/40 disabled:opacity-50">Yes, keep them</button>
          <button type="button" disabled={busy} onClick={() => void answer("end")} className="rounded border border-cobble-300 dark:border-cobble-800 px-2 py-1 font-medium hover:bg-cobble-100 dark:hover:bg-cobble-900/40 disabled:opacity-50">No, end them all</button>
        </span>
      ) : (
        <span className="text-faint">Open the sign-in link again to answer.</span>
      )}
    </div>
  );
}
