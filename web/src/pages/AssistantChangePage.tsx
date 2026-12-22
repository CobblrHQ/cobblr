import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast, usePageTitle } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "../lib/api";

/** The page a "Delete it?" notification opens (#9995): the one question, with
 *  Delete it and Keep it ready while it waits, and what became of it once it
 *  has been answered, withdrawn or has lapsed. A tap on the push lands here
 *  whether the app was closed, in the background or open on another page. */
export function AssistantChangePage() {
  usePageTitle("An assistant asked to delete something");
  const { id = "" } = useParams();
  const { activeSlug } = useActiveOrg();
  const slug = activeSlug ?? "";
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const change = useQuery({ queryKey: ["assistant-change", slug, id], queryFn: () => api.getAssistantChange(slug, id), enabled: !!slug && !!id });

  const answer = async (which: "delete" | "keep") => {
    setBusy(true);
    try {
      const r = await api.answerAssistantChange(slug, id, which);
      toast.success(r.message);
    } catch (err) {
      toast.error(errorSentence(err));
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["assistant-change", slug, id] });
      void qc.invalidateQueries({ queryKey: ["attention", slug] });
    }
  };

  if (change.isLoading) return <p role="status">Loading the request…</p>;
  if (change.isError) {
    return (
      <div className="space-y-3" data-testid="assistant-change-gone">
        <p role="alert">That request is not here any more, so nothing is waiting on you.</p>
        <Link to="/me/notifications" className="text-sm underline">Back to your notifications</Link>
      </div>
    );
  }
  const c = change.data!;
  return (
    <div className="space-y-4" data-testid="assistant-change-page" data-status={c.status}>
      <p className="text-base break-words">{c.says}</p>
      {c.status === "waiting" ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void answer("delete")} className="min-h-11 rounded-lg bg-ember-600 px-4 text-sm font-medium text-white disabled:opacity-50">
            Delete it
          </button>
          <button type="button" disabled={busy} onClick={() => void answer("keep")} className="min-h-11 rounded-lg border border-line px-4 text-sm font-medium disabled:opacity-50">
            Keep it
          </button>
        </div>
      ) : (
        <p className="text-xs text-muted">
          Asked {new Date(c.asked_at).toLocaleString()}
          {c.decided_at ? ` · answered ${new Date(c.decided_at).toLocaleString()}` : ""}
        </p>
      )}
      <Link to="/me/notifications" className="text-sm underline">Your notifications</Link>
    </div>
  );
}
