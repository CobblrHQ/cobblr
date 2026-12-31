// The dialogs that name a workspace: a new one, and a rename. Loaded when one
// is opened, so no first page load carries them.
import { errorSentence } from "@cobblr/platform-web";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { api, type OrgMembership } from "../lib/api";
import { useAuth } from "../auth/AuthContext";
import { displaySlug, slugifyHandle } from "../lib/workspaceSlug";
import { Modal, useToast } from "@cobblr/platform-web";

/** Owner-only rename. Display name is the safe, recommended path; changing the
 *  URL slug is an explicit "advanced" opt-in (it breaks existing links). */
export function RenameWorkspaceModal({
  open,
  org,
  isActive,
  onClose,
}: {
  open: boolean;
  org: OrgMembership | null;
  isActive: boolean;
  onClose: () => void;
}) {
  const { refreshMe } = useAuth();
  const toast = useToast();
  const [name, setName] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [slug, setSlug] = useState("");
  // While false, the handle tracks the name (auto-suggested). Once the user
  // edits the handle directly, it stops following so we don't clobber their
  // choice. A bare rename never saves the suggested handle anyway — the slug is
  // only persisted when Advanced is expanded (see the rename mutation).
  const [slugTouched, setSlugTouched] = useState(false);

  useEffect(() => {
    if (open && org) {
      setName(org.name);
      setSlug(displaySlug(org.slug));
      setAdvanced(false);
      setSlugTouched(false);
    }
  }, [open, org]);

  const rename = useMutation({
    mutationFn: () => {
      const body: { name?: string; slug?: string } = {};
      if (org && name.trim() && name.trim() !== org.name) body.name = name.trim();
      if (org && advanced && slug.trim() && slug.trim() !== displaySlug(org.slug)) body.slug = slug.trim();
      // GATED-BY: WorkspaceSwitcher opens this only from its owned rows (org.role === "owner"), the route's owner floor
      return api.renameOrg(org!.slug, body);
    },
    onSuccess: async (r) => {
      toast.success("Workspace renamed.");
      onClose();
      // If the slug changed for the workspace we're currently in, the URL
      // basename is now stale — hard-navigate to the new one. Otherwise just
      // refresh the orgs list so the new name shows in the switcher.
      if (org && r.slug !== org.slug && isActive) {
        window.location.assign(`/w/${r.slug}/dashboard`);
      } else {
        await refreshMe();
      }
    },
    onError: (e: unknown) => {
      toast.error(errorSentence(e, "Couldn't rename the workspace."));
    },
  });

  const slugChanged = !!org && advanced && slug.trim() !== "" && slug.trim() !== displaySlug(org.slug);
  const nameChanged = !!org && name.trim() !== "" && name.trim() !== org.name;
  const canSave = !!org && (nameChanged || slugChanged) && !rename.isPending;
  // A handle the current name would produce, offered as a one-tap fill when it
  // differs from what's in the field (e.g. the slug was auto-generated from a
  // username at signup and no longer matches a renamed workspace).
  const slugSuggestion = slugifyHandle(name);
  const showSlugSuggestion = slugSuggestion !== "" && slugSuggestion !== slug.trim();

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    rename.mutate();
  }

  return (
    <Modal open={open} onClose={onClose} title="Rename workspace" size="sm">
      <form onSubmit={submit} className="space-y-4">
        <label className="block">
          <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
            Workspace name
          </span>
          <input
            value={name}
            onChange={(e) => {
              const v = e.target.value;
              setName(v);
              if (!slugTouched) setSlug(slugifyHandle(v));
            }}
            className="input"
            autoFocus
            maxLength={120}
          />
          <span className="mt-1 block text-[11px] text-muted dark:text-slate-400">
            Safe to change anytime - only the display name updates. Links keep working.
          </span>
        </label>

        {!advanced ? (
          <button
            type="button"
            onClick={() => setAdvanced(true)}
            className="text-[11px] text-faint dark:text-slate-500 hover:text-accent transition"
          >
            Advanced - change the URL too →
          </button>
        ) : (
          <label className="block">
            <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
              URL handle
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-mono text-faint dark:text-slate-500 shrink-0">/w/</span>
              <input
                value={slug}
                onChange={(e) => {
                  setSlug(e.target.value);
                  setSlugTouched(true);
                }}
                className="input font-mono"
                maxLength={60}
                placeholder="my-workspace"
              />
            </div>
            {showSlugSuggestion && (
              <button
                type="button"
                onClick={() => {
                  setSlug(slugSuggestion);
                  setSlugTouched(true);
                }}
                className="mt-1 text-[11px] text-accent hover:underline"
              >
                Suggest from name: /w/{slugSuggestion}
              </button>
            )}
            <span className="mt-1 block text-[11px] text-ember-600 dark:text-ember-400">
              ⚠ Risky - every existing bookmark, shared link, and API token that
              uses the old URL will break. Only change this if you know what you're doing.
            </span>
          </label>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-line dark:border-slate-700">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSave}
            className="px-3 py-1.5 rounded-md text-sm font-medium bg-slate-700 hover:bg-slate-600 text-mortar-50 transition disabled:opacity-50"
          >
            {rename.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function CreateWorkspaceModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (slug: string) => void;
}) {
  const [name, setName] = useState("");
  // "A friend sent me their setup" — an exported blueprint file seeds the new
  // workspace's whole configuration (modules, trackers, fields, views).
  const [blueprint, setBlueprint] = useState<{ manifest: unknown; label: string } | null>(null);
  const [bpError, setBpError] = useState<string | null>(null);
  const toast = useToast();

  // Reset the form whenever the modal re-opens.
  useEffect(() => {
    if (open) {
      setName("");
      setBlueprint(null);
      setBpError(null);
    }
  }, [open]);

  const create = useMutation({
    mutationFn: () => api.createOrg(name.trim(), blueprint ? { blueprint: blueprint.manifest } : undefined),
    onSuccess: (r) => {
      toast.success(
        r.blueprint_applied
          ? `Workspace "${r.org.name}" created from "${r.blueprint_applied.name}".`
          : `Workspace "${r.org.name}" created.`,
      );
      onCreated(r.slug);
    },
    onError: (e: unknown) => {
      toast.error(errorSentence(e, "Couldn't create workspace."));
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    create.mutate();
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New workspace"
      subtitle="separate tenant DB · separate data · same login"
      size="sm"
    >
      <form onSubmit={submit} className="space-y-4">
        <label className="block">
          <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
            Workspace name
          </span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Lego hoard"
            className="input"
            autoFocus
            maxLength={120}
          />
        </label>
        <label className="block">
          <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
            Start from a blueprint (optional)
          </span>
          <input
            type="file"
            accept="application/json,.json"
            onChange={(e) => {
              setBpError(null);
              setBlueprint(null);
              const f = e.target.files?.[0];
              if (!f) return;
              void f.text().then((txt) => {
                try {
                  const manifest = JSON.parse(txt) as { name?: unknown };
                  setBlueprint({ manifest, label: typeof manifest.name === "string" ? manifest.name : f.name });
                  if (!name.trim() && typeof manifest.name === "string") setName(manifest.name.slice(0, 120));
                } catch {
                  setBpError("That file isn't valid JSON. Export a blueprint from Configuration → Backup & blueprints.");
                }
              });
            }}
            className="block w-full text-xs text-muted dark:text-slate-400 file:mr-2 file:rounded file:border-0 file:bg-subtle dark:file:bg-slate-800 file:px-2 file:py-1 file:text-xs file:text-content dark:file:text-mortar-200"
          />
          {blueprint && (
            <span className="mt-1 block text-[11px] text-moss-700 dark:text-moss-300">
              Will be set up from “{blueprint.label}” - a friend's exported setup works here (config only, no data).
            </span>
          )}
          {bpError && <span className="mt-1 block text-[11px] text-ember-600 dark:text-ember-300">{bpError}</span>}
        </label>
        <p className="text-xs text-muted dark:text-slate-400">
          A new workspace is a clean, separate space with its own data. Nothing
          you add here shows up in your other workspaces, and it starts ready to
          use with the same features turned on.
        </p>
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-line dark:border-slate-700">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!name.trim() || create.isPending}
            className="px-3 py-1.5 rounded-md text-sm font-medium bg-slate-700 hover:bg-slate-600 text-mortar-50 transition disabled:opacity-50"
          >
            {create.isPending ? "Creating…" : "Create workspace"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
