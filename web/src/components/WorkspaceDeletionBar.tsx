// The strip every member sees while a workspace is set to be deleted: the day
// it goes, and for an owner the way to keep it. Deleting a workspace is never a
// surprise to the people in it (CLAUDE.md section 7: a backup, a grace period,
// then the drop), and the owner who asked can change their mind from any page.
//
// Its own strip rather than a state of WorkspaceStateBar: a trial or a kept
// sandbox can be set to be deleted too, and the two lines are about different
// things. Both join the bottom dock, which stacks them.
import { errorSentence } from "@cobblr/platform-web";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { FloatingChrome, useToast } from "@cobblr/platform-web";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { api } from "../lib/api";
import { workspaceStateKey, workspaceTrialQuery } from "../lib/workspace-trial";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { untilDate } from "./WorkspaceStateBar";

export function useWorkspaceDeletion(slug: string) {
  const q = useQuery({ ...workspaceTrialQuery(slug), enabled: !!slug });
  const due = q.data?.deletion_due_at ? Date.parse(q.data.deletion_due_at) : null;
  return { dueAt: due, loading: q.isLoading, backupNotice: q.data?.backup_notice };
}

export function useKeepWorkspace(slug: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: () => api.keepWorkspace(slug),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: workspaceStateKey(slug) });
      toast.success("Kept. This workspace is no longer set to be deleted.");
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't keep the workspace")),
  });
}

export function WorkspaceDeletionBar({ slug }: { slug: string }) {
  const { activeOrg } = useActiveOrg();
  const { dueAt, backupNotice } = useWorkspaceDeletion(slug);
  const keep = useKeepWorkspace(slug);
  if (dueAt == null) return null;
  const owner = roleSatisfies(activeOrg?.role, ["owner"]);
  return (
    <FloatingChrome
      anchor="bottom"
      className="z-40 border-t px-4 py-2 text-sm flex flex-wrap items-center justify-center gap-x-3 gap-y-2 bg-ember-50 dark:bg-ember-950 border-ember-300 dark:border-ember-800"
      data-testid="workspace-deletion"
    >
      <span className="text-ember-700 dark:text-ember-300 font-medium text-center leading-snug">
        This workspace and everything in it will be deleted on {untilDate(dueAt)}.
        {owner ? "" : " Ask an owner if it should stay."}
        {backupNotice && <> {backupNotice}</>}
      </span>
      {owner && (
        <span className="flex flex-wrap justify-center items-center gap-2 min-w-0">
          <Link to="/configuration/backup" className="min-h-11 inline-flex items-center underline text-ember-800 dark:text-ember-200">
            Download a backup
          </Link>
          <button
            type="button"
            onClick={() => keep.mutate()}
            disabled={keep.isPending}
            className="min-h-11 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white font-medium px-3 py-1 transition disabled:opacity-50"
          >
            {keep.isPending ? "Keeping…" : "Keep this workspace"}
          </button>
        </span>
      )}
    </FloatingChrome>
  );
}
