// Asked once, never done for them: sign out everywhere after a security update.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useImpersonation } from "../lib/impersonation";
import { thisPushEndpoint } from "../lib/push-device";

const TIP = "security:sign-out-once";

export function SecurityCard() {
  const qc = useQueryClient();
  const viewing = useImpersonation();
  const card = useQuery({ queryKey: ["security-card"], enabled: !viewing, queryFn: () => api.securityCard() });
  const done = () => qc.setQueryData(["security-card"], { show: false });
  const dismiss = useMutation({ mutationFn: () => api.tipDismissed(TIP), onSuccess: done });
  const signOut = useMutation({
    mutationFn: async () => {
      await api.signOutEverywhere(await thisPushEndpoint());
      await api.tipDismissed(TIP);
    },
    onSuccess: done,
  });
  if (viewing || !card.data?.show) return null;
  const busy = signOut.isPending || dismiss.isPending;
  return (
    <div className="card p-4 space-y-2" data-testid="security-card">
      <div className="text-[10px] uppercase tracking-widest text-faint dark:text-slate-500">needs you</div>
      <p className="text-sm">A security update changed how sign-ins work. Sign out everywhere once to be sure.</p>
      <p className="text-sm text-muted dark:text-slate-400">
        Signing out does not end API tokens. Check yours under <Link to="/configuration/tokens" className="text-accent hover:underline">API tokens</Link>.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="rounded bg-accent px-3 py-1.5 text-sm text-white disabled:opacity-50" disabled={busy} onClick={() => signOut.mutate()}>
          Sign out everywhere
        </button>
        <button type="button" className="rounded border border-line px-3 py-1.5 text-sm text-content disabled:opacity-50" disabled={busy} onClick={() => dismiss.mutate()}>
          Dismiss
        </button>
      </div>
      {(signOut.isError || dismiss.isError) && <p className="text-sm text-red-600 dark:text-red-400">That did not go through. Try again.</p>}
    </div>
  );
}
