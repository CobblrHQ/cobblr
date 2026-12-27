// A Bambu print that came from MakerWorld: its model's own page, and the one
// button that keeps the model (a Models record with its link and its file).
// Contributed into the print's detail dialog; shown only for a print with a
// MakerWorld model number.
import { safeHref } from "@cobblr/platform-contract/safe-href";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast, errorSentence, WorkspaceLink } from "@cobblr/platform-web";
import { api, type DigifabHistory } from "../../lib/api";
import { useActiveOrg } from "../../auth/ActiveOrgContext";

type Item = DigifabHistory["recent"][number];

export function MakerWorldSection({ item }: { item: Item }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const mw = item.makerworld;
  const keep = useMutation({
    mutationFn: () => api.keepDigifabModel(activeSlug!, { connection_id: item.connection_id!, task_id: item.task_id! }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["digifab-history"] });
      toast.success(r.file === "none" ? `Model kept. Its file could not be fetched: ${r.why_no_file ?? "no link"}` : "Model kept with its file.");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (!mw) return null;
  const canKeep = !!item.connection_id && !!item.task_id;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="makerworld-section">
      <a href={safeHref(mw.url)} target="_blank" rel="noreferrer" className="rounded border border-line dark:border-slate-700 px-3 py-1.5 hover:bg-subtle dark:hover:bg-slate-800">
        Open on MakerWorld
      </a>
      {mw.record_id ? (
        <WorkspaceLink slug={activeSlug!} to={`/instances/models/${mw.record_id}`} className="rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 py-1.5">
          Open this model
        </WorkspaceLink>
      ) : (
        canKeep && (
          <button type="button" disabled={keep.isPending} onClick={() => keep.mutate()} className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-60 text-white px-3 py-1.5">
            {keep.isPending ? "Keeping…" : "Keep this model"}
          </button>
        )
      )}
    </div>
  );
}
