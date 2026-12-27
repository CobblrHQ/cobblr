// Header workspace chip + popover. Click the active workspace name
// to open a popover listing every org the user belongs to (active
// one checkmarked) plus a "Create new workspace" footer that
// launches the CreateWorkspaceModal.
//
// Your OWNED workspaces are drag-to-reorder (a per-user order persisted via
// PATCH /me/workspaces/order) and renamable (owner-only; display name is safe,
// the URL slug is an advanced/risky opt-in). Shared workspaces stay grouped
// below in their persisted order.

import { errorSentence } from "@cobblr/platform-web";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { Star, ChevronDown, GripVertical, LogOut, Pencil, Plus, Sliders, Users } from "lucide-react";
import { useSortKit, type SortKit } from "./sort-kit-static";
import { api, type OrgMembership } from "../lib/api";
import { useAuth } from "../auth/AuthContext";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { displaySlug, slugifyHandle } from "../lib/workspaceSlug";
import { Modal, useToast, PopoverLayer, lazyOverlay } from "@cobblr/platform-web";

const MembersModal = lazyOverlay(() => import("./MembersModal").then((m) => ({ default: m.MembersModal })));
import { LeaveWorkspaceModal } from "./LeaveWorkspaceModal";

export function WorkspaceSwitcher({ inline = false }: { inline?: boolean } = {}) {
  const { orgs, setOrgs, refreshMe } = useAuth();
  const { activeOrg, activeSlug, setActiveSlug } = useActiveOrg();
  const navigate = useNavigate();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [manageSlug, setManageSlug] = useState<string | null>(null);
  const [renameSlug, setRenameSlug] = useState<string | null>(null);
  const [leaveSlug, setLeaveSlug] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // The menu is portaled to <body> so the header's `overflow-x-clip` (which
  // also clips vertically per spec) + backdrop-blur don't hide it. Positioned
  // with `fixed` from the button's rect.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // Drag only after a 6px move so a plain click on a row still selects it.
  // Drag-to-reorder arrives after the first paint (sort-kit.tsx); until then
  // the rows draw without their grip.
  const K = useSortKit();

  useLayoutEffect(() => {
    if (!open || inline) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) {
        // Clamp so the 288px (w-72) menu stays on-screen on narrow phones.
        const left = Math.max(8, Math.min(r.left, window.innerWidth - 288 - 8));
        setPos({ top: r.bottom + 4, left });
      }
    };
    place();
    // Reposition on scroll/resize so it stays anchored to the button.
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  // Close on outside click (button OR the portaled menu).
  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  function pick(slug: string) {
    setActiveSlug(slug);
    setOpen(false);
  }

  // Star = the workspace a fresh device opens into. Optimistic (flip the flag
  // locally so the star updates instantly), then persist; refreshMe reconciles.
  const defaultMut = useMutation({
    mutationFn: (slug: string | null) => api.setDefaultWorkspace(slug),
    onSuccess: () => { void refreshMe(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't set the default")),
  });
  function toggleDefault(slug: string, isDefault: boolean) {
    setOrgs(orgs.map((o) => ({ ...o, is_default: o.slug === slug ? !isDefault : false })));
    defaultMut.mutate(isDefault ? null : slug);
  }

  function openCreate() {
    setOpen(false);
    setCreateOpen(true);
  }

  function handleCreated(slug: string) {
    setCreateOpen(false);
    // Navigate straight into the new workspace. We can't use setActiveSlug here:
    // it looks the slug up in useAuth().orgs, which hasn't refreshed with the
    // just-created workspace yet, so it silently no-ops and you're stranded on
    // the old workspace (the reported bug). The full slug resolves as a URL
    // handle on the fresh load, where auth re-fetches orgs incl. the new one.
    window.location.assign(`/w/${slug}/dashboard`);
  }

  // GATED-BY: rename is offered only on a workspace its row says this person owns, the floor platform:rename-workspace keeps
  const owned = orgs.filter((o) => o.role === "owner");
  const shared = orgs.filter((o) => o.role !== "owner");

  // Persist a new order for the OWNED group. We optimistically reorder locally,
  // then persist the full sequence (owned-then-shared) so positions are stable.
  async function persistOrder(nextOwned: OrgMembership[]) {
    const next = [...nextOwned, ...shared];
    setOrgs(next);
    try {
      await api.reorderWorkspaces(next.map((o) => o.slug));
    } catch {
      toast.error("Couldn't save the new order.");
      await refreshMe(); // revert to the server's truth
    }
  }

  function onDrop(activeId: string, overId: string) {
    if (activeId === overId) return;
    const from = owned.findIndex((o) => o.slug === activeId);
    const to = owned.findIndex((o) => o.slug === overId);
    if (from < 0 || to < 0) return;
    const next = [...owned];
    next.splice(to, 0, ...next.splice(from, 1));
    void persistOrder(next);
  }

  const header = (label: string, border: boolean) => (
    <li
      className={
        "px-3 pt-2 pb-1 text-[9px] uppercase tracking-widest text-muted dark:text-slate-500 " +
        (border ? "border-t border-line dark:border-slate-800 mt-1" : "")
      }
    >
      {label}
    </li>
  );

  if (activeOrg?.role === "viewer") return <div className="relative min-w-0">
    <button ref={btnRef} type="button" className="btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>{activeOrg.name}</button>
    {open && <div className="absolute z-50 max-h-[60dvh] overflow-y-auto overscroll-contain rounded border border-line bg-surface p-2" ref={menuRef}>
      {orgs.map(org => <button type="button" key={org.slug} className="block px-3 py-2" onClick={() => pick(org.slug)}>{org.name}</button>)}
    </div>}
  </div>;

  // min-w-0 here AND on the button so the name actually truncates to the space
  // left after the icons — otherwise on a narrow (mobile) header the full
  // workspace name renders and the action icons overlap it. A phone's sides
  // are 4 px, not 8: those 8 px let "Sam's Workshop" fit at 375 (#9278).
  return (
    <div className="relative min-w-0">
      <button
        ref={btnRef}
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 px-1 md:px-2 py-1 rounded text-sm text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 transition min-w-0 max-w-full"
        title={activeOrg ? `${activeOrg.name} · ${displaySlug(activeOrg.slug)}` : "Pick a workspace"}
      >
        {/* No hard max-width: show the full workspace name when the row has room.
            The flex min-w-0 above still truncates it FIRST (protecting the icons)
            only when the header genuinely runs out of space. */}
        <span className="truncate">{activeOrg?.name ?? "—"}</span>
        <ChevronDown size={12} className="text-faint shrink-0" />
      </button>
      {open && inline && (
        // Sidebar accordion ("no dropdowns in the sidebar"): the same body,
        // in-flow under the workspace row. Drag-reorder + manage/rename all
        // work identically — only the container changed. menuRef keeps the
        // click-outside handler from eating clicks INSIDE the accordion
        // (mousedown-close would fire before a row's onClick and swallow it).
        // -mr-3 cancels the sidebar header's right px-3 so the list's scrollbar
        // reaches the sidebar edge instead of floating a padding-width in (reported
        // 2026-07-29). Left stays padded so rows keep aligning with the trigger.
        <div ref={menuRef} className="-mr-3 border-b border-line dark:border-slate-800 max-h-[50vh] overflow-y-auto">
          <ul className="max-h-80 overflow-y-auto">
            {owned.length > 0 && header("your workspaces", false)}
            {owned.length > 0 && (
              <K.Root grip="pointer" onDrop={onDrop}>
                <K.Group ids={owned.map((o) => o.slug)}>
                  {owned.map((o) => (
                    <SortableRow
                      key={o.id}
                      K={K}
                      org={o}
                      active={o.slug === activeSlug}
                      onPick={() => pick(o.slug)}
                      onManage={() => { setOpen(false); setManageSlug(o.slug); }}
                      onRename={() => { setOpen(false); setRenameSlug(o.slug); }}
                      onSetDefault={() => toggleDefault(o.slug, !!o.is_default)}
                    />
                  ))}
                </K.Group>
              </K.Root>
            )}
            {shared.length > 0 && header("shared with you", owned.length > 0)}
            {shared.map((o) => (
              <WorkspaceRow
                key={o.id}
                org={o}
                active={o.slug === activeSlug}
                onPick={() => pick(o.slug)}
                onManage={o.role === "admin" ? () => { setOpen(false); setManageSlug(o.slug); } : undefined}
                onSetDefault={() => toggleDefault(o.slug, !!o.is_default)}
                onLeave={() => { setOpen(false); setLeaveSlug(o.slug); }}
              />
            ))}
          </ul>
          {/* Workspace-level actions live HERE, not as a dashboard bar — the old
              identity header spent the dashboard's top row repeating what this
              switcher already says. */}
          <button
            onClick={() => { setOpen(false); navigate("/configuration"); }}
            className="w-full text-left px-3 py-2 border-t border-line dark:border-slate-700 hover:bg-subtle dark:hover:bg-slate-800 transition flex items-center gap-2 text-sm text-content dark:text-mortar-200"
            title="Turn on modules, install a bundle, customize this workspace"
          >
            <Sliders size={13} className="text-accent" />
            Customize workspace
          </button>
          <button
            onClick={openCreate}
            className="w-full text-left px-3 py-2 border-t border-line dark:border-slate-700 hover:bg-subtle dark:hover:bg-slate-800 transition flex items-center gap-2 text-sm text-accent dark:text-cobble-300"
          >
            <Plus size={13} />
            Create new workspace
          </button>
        </div>
      )}
      {open && !inline && pos && createPortal(
        <PopoverLayer
          ref={menuRef}
          style={{ top: pos.top, left: pos.left }}
          className="w-72 max-w-[calc(100vw-1rem)] rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 shadow-lg z-[100] overflow-hidden"
        >
          <ul className="max-h-80 overflow-y-auto">
            {owned.length > 0 && header("your workspaces", false)}
            {owned.length > 0 && (
              <K.Root grip="pointer" onDrop={onDrop}>
                <K.Group ids={owned.map((o) => o.slug)}>
                  {owned.map((o) => (
                    <SortableRow
                      key={o.id}
                      K={K}
                      org={o}
                      active={o.slug === activeSlug}
                      onPick={() => pick(o.slug)}
                      onManage={() => { setOpen(false); setManageSlug(o.slug); }}
                      onRename={() => { setOpen(false); setRenameSlug(o.slug); }}
                      onSetDefault={() => toggleDefault(o.slug, !!o.is_default)}
                    />
                  ))}
                </K.Group>
              </K.Root>
            )}
            {shared.length > 0 && header("shared with you", owned.length > 0)}
            {shared.map((o) => (
              <WorkspaceRow
                key={o.id}
                org={o}
                active={o.slug === activeSlug}
                onPick={() => pick(o.slug)}
                onManage={o.role === "admin" ? () => { setOpen(false); setManageSlug(o.slug); } : undefined}
                onSetDefault={() => toggleDefault(o.slug, !!o.is_default)}
                onLeave={() => { setOpen(false); setLeaveSlug(o.slug); }}
              />
            ))}
          </ul>
          {/* Workspace-level actions live HERE, not as a dashboard bar — the old
              identity header spent the dashboard's top row repeating what this
              switcher already says. */}
          <button
            onClick={() => { setOpen(false); navigate("/configuration"); }}
            className="w-full text-left px-3 py-2 border-t border-line dark:border-slate-700 hover:bg-subtle dark:hover:bg-slate-800 transition flex items-center gap-2 text-sm text-content dark:text-mortar-200"
            title="Turn on modules, install a bundle, customize this workspace"
          >
            <Sliders size={13} className="text-accent" />
            Customize workspace
          </button>
          <button
            onClick={openCreate}
            className="w-full text-left px-3 py-2 border-t border-line dark:border-slate-700 hover:bg-subtle dark:hover:bg-slate-800 transition flex items-center gap-2 text-sm text-accent dark:text-cobble-300"
          >
            <Plus size={13} />
            Create new workspace
          </button>
        </PopoverLayer>,
        document.body,
      )}
      <CreateWorkspaceModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
      />
      <MembersModal
        open={!!manageSlug}
        onClose={() => setManageSlug(null)}
        slug={manageSlug ?? ""}
      />
      <RenameWorkspaceModal
        open={!!renameSlug}
        org={orgs.find((o) => o.slug === renameSlug) ?? null}
        isActive={renameSlug === activeSlug}
        onClose={() => setRenameSlug(null)}
      />
      <LeaveWorkspaceModal
        workspace={orgs.find((o) => o.slug === leaveSlug) ?? null}
        isActive={leaveSlug === activeSlug}
        onClose={() => setLeaveSlug(null)}
      />
    </div>
  );
}

/** One workspace row. `dragHandle` is supplied by SortableRow for owned rows. */
function WorkspaceRow({
  org: o,
  active,
  onPick,
  onManage,
  onRename,
  onSetDefault,
  onLeave,
  dragHandle,
}: {
  org: OrgMembership;
  active: boolean;
  onPick: () => void;
  onManage?: () => void;
  onRename?: () => void;
  onSetDefault?: () => void;
  /** A workspace somebody else owns: leave it. */
  onLeave?: () => void;
  dragHandle?: React.ReactNode;
}) {
  return (
    <li className="group relative flex items-stretch hover:bg-subtle dark:hover:bg-slate-800 transition">
      {/* Active workspace = a thin accent bar on the far left, NOT a reserved
          checkmark column. The old transparent <Check> reserved ~20px on every
          inactive row (feedback: "dead space, names can move left"). The bar
          costs zero layout width, so every name starts at the same left edge. */}
      {active && (
        <span aria-hidden className="absolute left-0 inset-y-1.5 w-[3px] rounded-full bg-accent dark:bg-cobble-400" />
      )}
      {dragHandle}
      <button onClick={onPick} className="flex-1 text-left pl-2.5 pr-3 py-2 min-w-0" aria-current={active ? "true" : undefined}>
        <div className={"text-sm truncate flex items-center gap-1.5 " + (active ? "text-accent dark:text-cobble-200 font-medium" : "text-content dark:text-mortar-100")}>
          <span className="truncate">{o.name}</span>
          {/* On a workspace you don't own, your role is the key signal. */}
          {o.role !== "owner" && (
            <span className="shrink-0 text-[9px] uppercase tracking-wide px-1 py-0.5 rounded bg-cobble-50 dark:bg-cobble-900/30 text-accent dark:text-cobble-300">
              {o.role}
            </span>
          )}
        </div>
        <div className="text-[10px] font-mono text-faint dark:text-slate-500 truncate">
          {o.role !== "owner" && o.owner_name ? `owner: ${o.owner_name} · ` : ""}
          {displaySlug(o.slug)}
        </div>
      </button>
      {/* The DEFAULT star stays visible at rest — it's a meaningful indicator —
          then fades under the hover overlay (which carries its own toggle). */}
      {onSetDefault && o.is_default && (
        <button
          onClick={(e) => { e.stopPropagation(); onSetDefault(); }}
          className="px-2 shrink-0 text-accent dark:text-cobble-300 group-hover:opacity-0 transition-opacity"
          title="Unset default workspace (the one a fresh device opens)"
          aria-label="Unset default workspace"
        >
          <Star size={13} className="fill-current" />
        </button>
      )}
      {/* Hover actions OVERLAY the right edge (absolute + a background fade)
          rather than taking flex width, so revealing them never reflows or
          truncates the workspace name (feedback: "name gets hidden on mouse
          over"). A touch screen keeps them in the row's flow: focusing the
          name must not put the overlay under the finger before it lifts. */}
      <div className="absolute right-0 inset-y-0 flex items-stretch pl-10 hover-reveal transition-opacity bg-gradient-to-l from-subtle from-60% to-transparent dark:from-slate-800 [@media(hover:none)]:static [@media(hover:none)]:pl-0">
        {onSetDefault && (
          <button
            onClick={(e) => { e.stopPropagation(); onSetDefault(); }}
            className={"px-2 transition " + (o.is_default ? "text-accent dark:text-cobble-300" : "text-faint dark:text-slate-500 hover:text-accent dark:hover:text-cobble-300")}
            title={o.is_default ? "Unset default workspace (the one a fresh device opens)" : `Set ${o.name} as the default a fresh device opens into`}
            aria-label={o.is_default ? "Unset default workspace" : "Set as default workspace"}
          >
            <Star size={13} className={o.is_default ? "fill-current" : ""} />
          </button>
        )}
        {onRename && (
          <button
            aria-label={`Rename ${o.name}`}
            onClick={(e) => { e.stopPropagation(); onRename(); }}
            className="px-2 text-faint dark:text-slate-500 hover:text-accent dark:hover:text-cobble-300 transition"
            title={`Rename ${o.name}`}
          >
            <Pencil size={13} />
          </button>
        )}
        {onManage && (
          <button
            aria-label={`Manage members + invites for ${o.name}`}
            onClick={(e) => { e.stopPropagation(); onManage(); }}
            className="pl-2 pr-3 text-faint dark:text-slate-500 hover:text-accent dark:hover:text-cobble-300 transition"
            title={`Manage members + invites for ${o.name}`}
          >
            <Users size={13} />
          </button>
        )}
        {onLeave && (
          <button
            onClick={(e) => { e.stopPropagation(); onLeave(); }}
            className="pl-2 pr-3 text-faint dark:text-slate-500 hover:text-ember-600 dark:hover:text-ember-400 transition"
            title={`Leave ${o.name}`}
            aria-label={`Leave ${o.name}`}
          >
            <LogOut size={13} />
          </button>
        )}
      </div>
    </li>
  );
}

/** An owned row wrapped for drag-to-reorder (grip handle on the left). */
function SortableRow({ K, ...props }: {
  K: SortKit;
  org: OrgMembership;
  active: boolean;
  onPick: () => void;
  onManage: () => void;
  onRename: () => void;
  onSetDefault: () => void;
}) {
  // No click guard here: this row drags by its GripVertical handle only, and
  // its content is buttons rather than links, so a press on the row was never
  // ambiguous and there is no native link-drag to cancel.
  return (
    <K.Handled id={props.org.slug}>
      {(grip) => (
        <WorkspaceRow
          {...props}
          // role-gate: exact — Manage opens the members modal, which is
          // governance; an editor does not inherit it by rank.
          onManage={props.org.role === "owner" || props.org.role === "admin" ? props.onManage : undefined}
          dragHandle={
            grip && (
              <button
                type="button"
                {...grip}
                className="pl-1.5 pr-0.5 flex items-center text-faint/70 dark:text-slate-700 hover-reveal focus-visible:opacity-100 hover:text-muted dark:hover:text-slate-400 cursor-grab active:cursor-grabbing touch-none transition-opacity"
                title="Drag to reorder"
                aria-label="Drag to reorder"
              >
                <GripVertical size={12} />
              </button>
            )
          }
        />
      )}
    </K.Handled>
  );
}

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
