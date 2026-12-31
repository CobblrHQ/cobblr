// Configuration → Devices → App screens (#10295): pair a wall screen to one
// app, see each one and when it was last seen, and take it away.
//
// The tablet opens /screen/<workspace>/<app> and shows a code. Its owner
// types it here (or scans the tablet's QR, which opens this tab with the code
// filled in), sees which app it asks for and what that app reads, and allows
// it. It looks only until the owner ticks more.
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Monitor } from "lucide-react";
import { errorSentence, MutationError, relativeTime, useConfirm, useToast } from "@cobblr/platform-web";
import { copySaying } from "@cobblr/platform-web/copy-text";
import { countOf } from "@cobblr/platform-contract/plural";
import { normalizeStationCode } from "@cobblr/platform-contract/station-screen";
import type { AppScreenReads, AppScreenRow } from "@cobblr/platform-contract/app-screen";
import { api } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { ScreenPermissions } from "../components/ScreenPermissions";

const screensKey = (slug: string) => ["app-screens", slug] as const;

/** What the app reads, in a line: the owner allows that and no more. */
function readsLine(r: AppScreenReads): string {
  const parts = [
    r.views.length ? countOf(r.views.length, "saved view") : null,
    r.kinds.length ? countOf(r.kinds.length, "record kind") : null,
    r.sources.length ? countOf(r.sources.length, "live source") : null,
    r.questions ? "the machines' open questions" : null,
  ].filter((p): p is string => !!p);
  return parts.length ? `It reads ${parts.join(", ")}, and nothing else.` : "It reads none of your records.";
}

export function AppScreensPanel() {
  const { activeSlug: slug, activeOrg } = useActiveOrg();
  // role-gate: exact — what hangs on the wall with no sign-in is the owner's to allow; the server asks the same.
  const isOwner = activeOrg?.role === "owner";
  const [params] = useSearchParams();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [code, setCode] = useState(params.get("approve") ?? "");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState(params.get("app") ?? "");
  const again = () => void qc.invalidateQueries({ queryKey: screensKey(slug) });

  const screens = useQuery({ queryKey: screensKey(slug), queryFn: () => api.listAppScreens(slug), select: (r) => r.items, refetchInterval: 10_000 });
  const apps = useQuery({ queryKey: ["config-apps", slug], queryFn: () => api.listApps(slug) });
  const lookup = useMutation({ mutationFn: () => api.lookupAppScreen(slug, code) });
  const approve = useMutation({
    mutationFn: () => api.approveAppScreen(slug, code, name.trim() || undefined),
    onSuccess: (r) => {
      toast.success(`Allowed. ${r.name} now shows the app.`);
      setCode("");
      setName("");
      lookup.reset();
      again();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.removeAppScreen(slug, id),
    onSuccess: () => {
      toast.success("That screen is removed. It stopped at once.");
      again();
    },
  });
  const askRemove = async (s: AppScreenRow) => {
    if (await confirm({ title: `Remove ${s.name}?`, message: "It stops showing the app at once. To use it again you pair it again.", confirmLabel: "Remove", destructive: true })) remove.mutate(s.id);
  };

  const app = picked || apps.data?.items[0]?.slug || "";
  const link = app ? `${window.location.origin}/screen/${slug}/${app}` : "";
  const codeOk = !!normalizeStationCode(code);
  const box = "rounded-lg border border-line px-3 py-2 dark:border-slate-600 dark:bg-slate-800";
  const card = "rounded-xl border border-line p-4 dark:border-slate-700";

  return (
    <div className="space-y-6">
      <section className={card}>
        <h2 className="text-base font-semibold">Show an app on a screen</h2>
        <p className="mt-1 text-sm text-muted">Open the app's address on the tablet. It shows a code; type it below. The tablet is never signed in, and opens that one app.</p>
        {apps.data && !apps.data.items.length ? (
          <p className="mt-3 text-sm text-muted">There is no app yet. Make one under Configuration → Apps.</p>
        ) : (
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="mb-1 block text-muted">App</span>
              <select value={app} onChange={(e) => setPicked(e.target.value)} className={`${box} min-h-11`} aria-label="App to show">
                {(apps.data?.items ?? []).map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
              </select>
            </label>
            {link && (
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                <code className="break-all">{link}</code>
                <button type="button" className="inline-flex min-h-11 items-center gap-1 rounded-md border border-line px-3 dark:border-slate-600" onClick={() => void copySaying(toast, link, "Link copied")}>
                  <Copy size={14} /> Copy link
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      <section className={card}>
        <h2 className="text-base font-semibold">Allow a screen</h2>
        {!isOwner ? (
          <p className="mt-1 text-sm text-muted">Only the workspace's owner allows a screen.</p>
        ) : (
          <form
            className="mt-3 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!codeOk) return;
              if (lookup.data) approve.mutate();
              else lookup.mutate();
            }}
          >
            <label className="block text-sm">
              <span className="mb-1 block text-muted">Code the screen shows</span>
              <input
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.toUpperCase());
                  lookup.reset();
                  approve.reset();
                }}
                placeholder="ABC234"
                autoCapitalize="characters"
                className={`${box} w-40 text-lg tracking-widest`}
                aria-label="Code the screen shows"
              />
            </label>
            {lookup.data && (
              <div className="space-y-3" data-testid="app-screen-ask">
                <p className="text-sm">
                  This screen asks to show <b>{lookup.data.app_name}</b>. {readsLine(lookup.data.reads)} It looks only; you can allow more once it is paired.
                </p>
                <label className="block text-sm">
                  <span className="mb-1 block text-muted">Name of the screen</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={`${lookup.data.app_name} screen`} className={`${box} w-64 max-w-full`} />
                </label>
              </div>
            )}
            <button type="submit" disabled={!codeOk || lookup.isPending || approve.isPending} className="min-h-11 rounded-lg bg-cobble-600 px-4 py-2 font-medium text-white disabled:opacity-40">
              {lookup.data ? (approve.isPending ? "Allowing…" : "Allow this screen") : lookup.isPending ? "Looking…" : "Next"}
            </button>
            {(lookup.error ?? approve.error) && <p className="text-sm text-red-700 dark:text-red-300">{errorSentence(lookup.error ?? approve.error)}</p>}
          </form>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-base font-semibold">Paired screens</h2>
        {screens.isPending ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : screens.error ? (
          <p className="text-sm text-red-700 dark:text-red-300">{errorSentence(screens.error)}</p>
        ) : !screens.data?.length ? (
          <p className="text-sm text-muted">No screen is paired to an app yet.</p>
        ) : (
          <ul className="divide-y divide-line rounded-xl border border-line dark:divide-slate-700 dark:border-slate-700">
            {screens.data.map((s) => (
              <li key={s.id} className="space-y-2 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 font-medium"><Monitor size={14} aria-hidden /> {s.name}</div>
                    <div className="text-sm text-muted">
                      {s.app_name ?? "An app that is gone"} · allowed by {s.approved_by} · {s.last_seen_at ? `last seen ${relativeTime(s.last_seen_at)}` : "not seen yet"}
                    </div>
                  </div>
                  <button
                    type="button"
                    // A refused removal says why below the list (MutationError).
                    onClick={() => void askRemove(s)}
                    disabled={remove.isPending}
                    className="min-h-11 rounded-lg border border-red-300 px-3 py-1.5 text-sm text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950/40"
                  >
                    Remove
                  </button>
                </div>
                {isOwner && <ScreenPermissions slug={slug} screen={s} onSaved={again} />}
              </li>
            ))}
          </ul>
        )}
        <MutationError mutation={remove} className="mt-2" />
      </section>
    </div>
  );
}
