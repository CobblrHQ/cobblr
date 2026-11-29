// Bundle detail modal — used for both installed and featured (not
// yet installed) bundles. The two modes share the same preview shape
// (description, screenshots, readme, wires + field defs the manifest
// declares); the footer changes:
//
//   installed       → uninstall + download
//   featured/preview → install + download
//
// For installed bundles we additionally hit /bundles/:id to fetch the
// actually-installed wires/field-defs (in case the manifest drifted).

import { RemoveBundleDialog } from "./RemoveBundleDialog";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ArrowRight, CheckCircle2, ChevronDown, ChevronRight, Compass, Download, Package, Trash2 } from "lucide-react";
import { MarkdownText } from "@cobblr/platform-web";
import {
  ApiError,
  api,
  type PlatformBundle,
  type PlatformBundleManifest,
} from "../lib/api";
import {
  resolveBundleManifest,
  resolveNextSteps,
  deriveNextSteps,
  FEATURED_BUNDLES,
  type BundleNextStep,
} from "../lib/featured-bundles";
import { diffManifests, type Manifestish } from "../lib/bundle-diff";
import { recordSetup } from "../lib/setupCards";
import { changeWorkspaceShape, downloadBlob, Modal, NounChoiceButtons, useToast, useConfirm } from "@cobblr/platform-web";
import { installHeadline, installChanges } from "../lib/installSummary";
import { featureChangeToast } from "../lib/featureChangeToast";
import type { BundleConflictResolution, BundleInstallSummary } from "../lib/api";
import { releasesBetween } from "@cobblr/platform-contract/bundle-update-tier";
import { BundleUpdateConflicts, resolutionsFor, type ConflictChoice } from "./BundleUpdateConflicts";
import { doorLeadsSomewhere } from "../lib/discord-connect";
import { useDiscordStatus } from "../lib/useDiscordStatus";
import { dayLabel } from "@cobblr/platform-contract/day";
import { chosenNoun, fillNoun } from "@cobblr/platform-contract/kind-label";
import { errorSentence } from "@cobblr/platform-web";

interface InstalledMode {
  mode: "installed";
  bundle: PlatformBundle;
  /** Features to tick on opening, beside the ones already on: the chip a
   *  person tapped to get here ("Patterns"), so they are not asked twice. */
  turnOn?: string[];
}

interface FeaturedMode {
  mode: "featured";
  manifest: PlatformBundleManifest;
  /** Optional glyph from the featured catalog. */
  glyph?: string;
  /** Optional cleaner one-line blurb. */
  blurb?: string;
  /** Set to true if the bundle's external_id matches one already
   *  installed — the modal shows "Already installed" instead of
   *  enabling Install. */
  alreadyInstalled?: boolean;
  /** When alreadyInstalled, the internal id of the installed bundle, so
   *  the footer can offer an enabled Remove right from the marketplace
   *  modal (uninstall is keyed by internal id, not external_id). */
  installedBundleId?: string | null;
  /** When alreadyInstalled, the version currently installed — if it differs
   *  from this manifest's version, the modal offers an Update instead of just
   *  "Already installed". */
  installedVersion?: string | null;
  /** Post-install guided steps for the "what's next" panel. */
  nextSteps?: BundleNextStep[];
  /** First-run wizard mode: on a successful install, skip the "what's next"
   *  panel and navigate straight into the bundle's landing module (the first
   *  next-step, else the first required module) so the user isn't stranded. */
  autoLand?: boolean;
  /** Post-install hook. When set, it replaces autoLand + the "what's next"
   *  panel: after a successful install the modal calls this and closes, handing
   *  control back to the caller. The capture flow uses it to commit the pending
   *  captures onto the tables this install just created, then navigate. */
  onInstalled?: (result: InstallResult) => void | Promise<void>;
}

type InstallResult = Awaited<ReturnType<typeof api.installBundle>>;

/** A release date as the person reads it. `released_at` is a calendar day;
 *  parsed as-is it is UTC midnight, which is the day before everywhere west
 *  of Greenwich. */
function releaseDay(d: string): string {
  return dayLabel(d);
}

type Props = {
  open: boolean;
  onClose: () => void;
  slug: string;
} & (InstalledMode | FeaturedMode | { mode: null });

export function BundleDetailModal(props: Props) {
  const { open, onClose, slug } = props;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // First-run wizard: land the user inside the bundle on install instead of
  // showing the "what's next" panel (which is the right call from the
  // marketplace, but leaves a brand-new user a click short of their data).
  const autoLand = props.mode === "featured" && props.autoLand === true;
  // A caller-supplied post-install hook (the capture flow). Like autoLand it
  // replaces the "what's next" panel — the caller drives what happens next.
  const onInstalledCb = props.mode === "featured" ? props.onInstalled : undefined;
  const hasPostInstall = autoLand || !!onInstalledCb;
  // An installed bundle whose installed version differs from this manifest's
  // version → offer an Update (install supersedes by external_id).
  const installedVersion = props.mode === "featured" ? props.installedVersion ?? null : null;
  const isUpdate =
    props.mode === "featured" &&
    props.alreadyInstalled === true &&
    !!installedVersion &&
    installedVersion !== (props.manifest?.version ?? "");
  // A fresh install (featured bundle not yet installed) — the changelog is noise
  // for a first-time user, so we hide it. It only matters once installed/updating.
  const isFreshInstall = props.mode === "featured" && props.alreadyInstalled !== true;
  // After a successful install we keep the modal open and swap to a
  // "what's next" panel instead of dumping the user back on the page.
  // `reopened` = the user re-opened the "where to start" panel from an already-
  // installed bundle (no fresh "Added N fields" line — that's install-time only).
  const [justInstalled, setJustInstalled] = useState<
    | { wires: number; field_defs: number; reopened?: boolean; installed?: BundleInstallSummary }
    | null
  >(null);
  // Technical details (wires + custom fields + raw manifest) are collapsed by
  // default — a novice doesn't need them; the requires-modules row is the
  // always-visible accordion header.
  const [showTech, setShowTech] = useState(false);
  // Which optional features are checked. Lazy-init from each feature's `default`.
  // (Modal is keyed by bundle id in the parent, so this resets per bundle.)
  const [selectedFeatures, setSelectedFeatures] = useState<Set<string>>(
    () => new Set((props.mode === "featured" ? props.manifest.features : undefined)?.filter((f) => f.default && f.kind !== "integration").map((f) => f.key) ?? []),
  );

  // Fetch the actually-installed wires + field defs + the stored manifest (with
  // features) + enabled_features. Needed for the installed modal AND the
  // marketplace "Update" modal (featured mode on a bundle that's already
  // installed) — both want to reflect what's really installed, not defaults.
  const installedBundleId =
    props.mode === "installed"
      ? props.bundle.id
      : props.mode === "featured"
        ? (props.installedBundleId ?? null)
        : null;
  // Remove opens the one Remove dialog every door uses (RemoveBundleDialog):
  // the same words and the same choice about the bundle's records.
  const [removing, setRemoving] = useState(false);
  // Paused while the Remove dialog is up: the removal refreshes every query, and
  // this one would ask for the bundle it just took out and be refused (404).
  const detail = useQuery({
    queryKey: ["bundle-detail", slug, installedBundleId],
    queryFn: () => api.getBundle(slug, installedBundleId!),
    enabled: open && !!installedBundleId && !removing,
  });

  // Which modules are actually enabled in this workspace — so the read-only
  // "your features" view on an already-installed bundle can show a feature as ON
  // when the capability it brings is genuinely present (its module enabled),
  // even if this bundle's own record didn't carry it.
  const orgModules = useQuery({
    queryKey: ["org-modules", slug],
    queryFn: () => api.orgModules(slug),
    enabled: open,
  });
  const enabledModuleNames = useMemo(
    () => new Set((orgModules.data?.items ?? []).filter((m) => m.enabled).map((m) => m.name)),
    [orgModules.data],
  );
  const moduleNames = useMemo(
    () => Object.fromEntries((orgModules.data?.items ?? []).map((m) => [m.name, m.displayName])),
    [orgModules.data],
  );

  // Audit F3 — the "react" half needs take-backs. Version history: every
  // removed bundle row (update-replace / uninstall / revert) was snapshotted
  // server-side; list them here with one-tap restore. And on an update, a
  // field/wire-level DIFF of installed → incoming, so "v2.0" is a concrete
  // list, not a leap of faith.
  const histExternalId =
    props.mode === "installed"
      ? props.bundle.external_id
      : props.mode === "featured"
        ? (props.manifest?.id ?? "")
        : "";
  const history = useQuery({
    queryKey: ["bundle-history", slug, histExternalId],
    queryFn: () => api.bundleHistory(slug, histExternalId),
    enabled: open && !!histExternalId && (props.mode === "installed" || isUpdate),
  });
  const revertMut = useMutation({
    mutationFn: (snapshotId: string) => changeWorkspaceShape(qc, slug, () => api.bundleRevert(slug, snapshotId)),
    onSuccess: (r) => {
      toast.success(`Restored ${r.bundle.name} v${r.bundle.version}.`);
      onClose();
    },
    onError: (e) =>
      toast.error(
        e instanceof ApiError && e.status === 409
          ? "That version no longer fits this workspace (modules or kinds changed). Nothing was altered."
          : e instanceof Error
            ? errorSentence(e)
            : "Restore failed.",
      ),
  });
  const incomingManifest = props.mode === "featured" ? props.manifest : null;
  // What this update would change that the person had customised. The same
  // query key as the dashboard's update row, so the row that said "resolve
  // conflict" and this view read one answer.
  const updatePreview = useQuery({
    queryKey: ["bundle-update-preview", slug, incomingManifest?.id ?? "", incomingManifest?.version ?? ""],
    queryFn: () => api.validateBundle(slug, incomingManifest!),
    enabled: open && !!incomingManifest && (isUpdate || !!incomingManifest.record_actions),
    staleTime: 60_000,
  });
  const conflicts = updatePreview.data?.preview?.upgrade_conflicts ?? [];
  const [picked, setPicked] = useState<Record<string, ConflictChoice>>({});
  const updateDiff = useMemo(() => {
    const installedManifest = detail.data?.bundle?.manifest;
    if (!isUpdate || !installedManifest || !incomingManifest) return null;
    const d = diffManifests(installedManifest as Manifestish, incomingManifest as Manifestish);
    return d.empty ? null : d;
  }, [isUpdate, detail.data, incomingManifest]);

  // Seed the feature checkboxes from the bundle's stored enabled_features so the
  // checkboxes reflect what was ACTUALLY installed — for the installed modal and
  // the "Update" modal alike. Without this an already-installed bundle shows the
  // manifest defaults, which reads like a fresh install (the author: "the check boxes
  // should be checked to reflect what was actually installed").
  const alreadyInstalled = props.mode === "featured" && props.alreadyInstalled === true;
  useEffect(() => {
    if (!detail.data) return;
    if (alreadyInstalled) {
      // Locked, read-only view on an already-installed bundle: show a feature as
      // ON when its capability is actually present — either the bundle recorded
      // it OR the module(s) it needs are already enabled in this workspace (the author:
      // "I have digifab installed, the print-manager box should be checked for 3D
      // Printers"). The checkbox is disabled here, so this only reflects reality
      // — it never silently changes what's stored (the locked install path sends
      // enabled_features, not this set).
      const on = new Set(detail.data.bundle.enabled_features ?? []);
      for (const f of detail.data.bundle.manifest.features ?? []) {
        const reqs = f.requires ?? [];
        if (!on.has(f.key) && reqs.length > 0 && reqs.every((r) => enabledModuleNames.has(r.module))) {
          on.add(f.key);
        }
      }
      setSelectedFeatures(on);
    } else if (props.mode === "installed") {
      setSelectedFeatures(new Set([...(detail.data.bundle.enabled_features ?? []), ...(props.turnOn ?? [])]));
    }
  }, [props.mode, alreadyInstalled, detail.data, enabledModuleNames]);

  // The bundle to uninstall: the installed bundle in installed mode, or a
  // marketplace bundle the user already has installed (featured mode) so
  // Remove works from the marketplace modal too.
  const uninstallId =
    props.mode === "installed"
      ? props.bundle.id
      : props.mode === "featured"
        ? props.installedBundleId ?? null
        : null;

  // "What do you call these?": the word picked for each table that offers
  // words (#3650), asked on a first install with the default preselected.
  const [nounChoices, setNounChoices] = useState<Record<string, string>>({});
  const install = useMutation({
    mutationFn: (vars: { manifest: PlatformBundleManifest; confirm: boolean; enabledFeatures?: string[]; resolutions?: BundleConflictResolution[]; nounChoices?: Record<string, string> }) =>
      changeWorkspaceShape(qc, slug, () => api.installBundle(slug, vars.manifest, vars.confirm, vars.enabledFeatures, vars.resolutions, vars.nounChoices)),
    onSuccess: (r) => {
      if (isUpdate) toast.success(`Updated ${r.bundle.name}.`);
      else {
        const added = [...(r.applied.instances_created ?? []), ...(r.applied.auto_enabled_modules ?? []).map((m) => moduleNames[m] ?? m)];
        toast.action(`${r.bundle.name} is set up.${added.length ? ` In your menu now: ${added.join(", ")}.` : ""}`, {
          actionLabel: "Undo",
          // Ten seconds, like Remove's: with no time it sat over every later screen.
          duration: 10000,
          // UNDO: blind, narrow: uninstalls the bundle whatever version is installed by then; its records and lists stay (#9419 audit part 1)
          onAction: async () => {
            try {
              await changeWorkspaceShape(qc, slug, () => api.uninstallBundle(slug, r.bundle.id));
              toast.success("Setup removed. Your records and collections stay.");
              onClose();
            } catch (error) { toast.error(errorSentence(error, "Couldn't undo that.")); }
          },
        });
      }
      // Persist a "where to start" card to the dashboard so it's re-findable
      // after the user navigates away (the author: "I could never find it again").
      // Skip on an UPDATE — the user already onboarded; re-pinning the card +
      // showing the "where to start" panel again is noise (the author: "update is
      // done, just move on").
      if (props.mode === "featured" && props.manifest && !isUpdate) {
        recordSetup(slug, {
          externalId: r.bundle.external_id,
          name: r.bundle.name,
          glyph: props.glyph ?? "📦",
          nextSteps: deriveNextSteps(props.manifest, props.nextSteps, selectedFeatures),
        });
      }
      // Wizard mode + the post-install hook land/hand-off in handleInstall.
      // An update just closes — no "where to start". A fresh marketplace install
      // keeps the modal open on the guided "what's next" panel.
      if (hasPostInstall) {
        /* handleInstall runs landAfterInstall or onInstalled */
      } else if (isUpdate) {
        // Return the user to where they launched the update from (e.g. the
        // workspace home), not stranded on /bundles. Dashboard passes ?returnTo.
        const returnTo = searchParams.get("returnTo");
        if (returnTo) navigate(returnTo);
        else onClose();
      } else {
        setJustInstalled({ ...r.applied, ...(r.installed ? { installed: r.installed } : {}) });
      }
    },
    onError: (e: unknown) => {
      // `needs_enable` + `field_def_collision` are handled by handleInstall's
      // confirm prompts (enable-modules / replace-conflicting) — don't also
      // surface them as a raw error toast.
      if (e instanceof ApiError && (e.code === "needs_enable" || e.code === "field_def_collision")) return;
      toast.error(errorSentence(e));
      // The server may have finished what the answer never reached us for (a
      // proxy that dropped it): read the list again rather than trust the
      // screen, so an install that happened shows as installed.
      void qc.invalidateQueries({ queryKey: ["bundles", slug] });
    },
  });

  // Installed mode: change which optional features are on. ONE call: the api
  // re-applies the bundle with the new set on its upgrade path and reads its
  // own tables back, so the toast reports what stayed rather than what was
  // meant. This used to be composed here as uninstall then install, and the
  // uninstall tore the bundle's tables down: two yarn records vanished under
  // a dialog that promised "your entities stay" (#2889).
  const saveFeatures = useMutation({
    mutationFn: async () => {
      if (props.mode !== "installed" || !detail.data) throw new Error("bundle not loaded");
      return changeWorkspaceShape(qc, slug, () => api.setBundleFeatures(slug, props.bundle.id, [...selectedFeatures]));
    },
    onSuccess: (r) => {
      toast.success(featureChangeToast(r, detail.data?.bundle.manifest.features ?? []));
      onClose();
    },
    onError: (e: unknown) => {
      toast.error(e instanceof ApiError ? `The features were not saved: ${errorSentence(e)}` : "The features were not saved.");
      void qc.invalidateQueries({ queryKey: ["bundles", slug] });
    },
  });

  function handleUninstall() {
    if (uninstallId) setRemoving(true);
  }

  // Which features this workspace ACTUALLY has on. Until the detail query lands
  // this is null, meaning "not known yet" - distinct from "none", because
  // treating unknown as none is how a tick appears next to something nobody
  // agreed to.
  //
  // ABOVE the `props.mode === null` return on purpose: React identifies hooks by
  // call order, so a hook below a guard throws "rendered more hooks than during
  // the previous render" the moment the guard flips.
  const installedFeatureKeys = useMemo<Set<string> | null>(
    () => (detail.data ? new Set(detail.data.bundle.enabled_features ?? []) : null),
    [detail.data],
  );
  const showingInstalled = props.mode === "installed" || (props.mode === "featured" && alreadyInstalled);

  // Sync the boxes to the truth ONCE per bundle, when it arrives. The lazy init
  // read the incoming MANIFEST's defaults, so a feature the new version marks
  // default:true rendered ticked on an update even though it was not installed -
  // the modal said "an update never adds or removes capabilities" directly above
  // a ticked box for something nobody had ever agreed to.
  const syncedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!showingInstalled || !installedFeatureKeys) return;
    const id = detail.data?.bundle.id ?? null;
    if (!id || syncedFor.current === id) return;
    syncedFor.current = id;
    // Plus the feature whose chip opened this sheet, so the person who tapped
    // "Patterns" finds Patterns ticked and one Save away.
    setSelectedFeatures(new Set([...installedFeatureKeys, ...(props.mode === "installed" ? props.turnOn ?? [] : [])]));
  }, [showingInstalled, installedFeatureKeys, detail.data?.bundle.id]);

  // Tables in what would be installed that offer a choice of word.
  const nounOffers = useMemo(() => {
    if (props.mode !== "featured") return [];
    const resolved = resolveBundleManifest(props.manifest, selectedFeatures);
    return (resolved.provides_instances ?? [])
      .filter((i) => i.noun)
      .map((i) => ({ instance: i.instance_name, table: i.display_name, of: i.noun!.of, offer: i.noun! }));
  }, [props, selectedFeatures]);

  // Next steps are data (the dashboard card keeps them); whether one leads
  // anywhere on THIS server is asked when it is drawn.
  const discord = useDiscordStatus(open);

  if (props.mode === null || !open) return null;

  // Derive the shared rendering shape — the manifest for previews
  // comes from either the installed bundle's stored manifest or the
  // featured catalog's manifest.
  const manifest: PlatformBundleManifest | undefined =
    props.mode === "installed"
      ? ((detail.data?.bundle as { manifest?: PlatformBundleManifest } | undefined)?.manifest ??
        props.bundle.manifest)
      : props.manifest;

  // Featured bundles can carry opt-in features; merge the selected ones into
  // the manifest so the preview (wires/fields/requires/counts) and the install
  // all reflect exactly what the user checked. Base only in installed mode.
  // Opt-in features now live in the manifest. The featured preview merges the
  // checked ones for the live wires/fields/counts; install sends the FULL
  // manifest + the enabled keys and the backend resolves.
  const features = manifest?.features;
  const effectiveManifest: PlatformBundleManifest | undefined =
    props.mode === "featured" && features?.length && manifest
      ? resolveBundleManifest(manifest, selectedFeatures)
      : manifest;

  // In the marketplace/update modal on an ALREADY-INSTALLED bundle, the feature
  // checkboxes are locked: unchecking one there would turn "Update" into a
  // partial uninstall without saying so (feedback cbca6973 — "that's no longer
  // an update, that's a modify"). Changing features is its own intentional flow:
  // the installed bundle's modal (features + "Save feature changes").
  const featuresLocked = props.mode === "featured" && alreadyInstalled;

  /** A feature this version offers that the workspace has never turned on.
   *  Tickable even on a locked update - that is the whole point: the update can
   *  proceed, and the new thing is offered rather than assumed. */
  const isNewToYou = (key: string): boolean =>
    showingInstalled && installedFeatureKeys !== null && !installedFeatureKeys.has(key);

  function toggleFeature(key: string) {
    if (featuresLocked && !isNewToYou(key)) return;
    setSelectedFeatures((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const name = props.mode === "installed" ? props.bundle.name : manifest?.name ?? "";
  const externalId =
    props.mode === "installed" ? props.bundle.external_id : manifest?.id ?? "";
  const version = props.mode === "installed" ? props.bundle.version : manifest?.version ?? "";
  // On an update, the releases after the installed version; otherwise the
  // entry for the version shown.
  const releaseNotes = isUpdate
    ? releasesBetween(manifest?.releases, installedVersion, version)
    : (manifest?.releases ?? []).filter((r) => r.version === version);
  const author =
    props.mode === "installed" ? props.bundle.author : manifest?.author ?? null;
  const description =
    props.mode === "installed" ? props.bundle.description : (manifest?.description ?? null);

  // Install — transparently offering to enable any module the bundle
  // depends on. The backend answers 409 `needs_enable` with the list of
  // missing modules; instead of dead-ending on that error, we ask once
  // and re-install with confirm:true (enable + install in one step).
  // Wizard mode: where to drop the user after install — the first resolved
  // next-step's module, else the first required module. Same precedence the
  // "what's next" panel uses, so marketplace + wizard agree. If the bundle
  // shipped a pinned view for that module's entity kind, land IN that view
  // (e.g. Yarn → /inventory?view=<My yarn stash>), so the curated, grouped
  // surface is the landing — its empty-state still carries the add CTA.
  async function landAfterInstall() {
    if (!autoLand) return;
    // Instance bundles (Yarn/Hooks/Designs) land in their primary instance —
    // its own page with its own fields + add flow.
    const instances = effectiveManifest?.provides_instances ?? [];
    if (instances[0]) {
      onClose();
      navigate(`/instances/${instances[0].instance_name}`);
      return;
    }
    const steps = resolveNextSteps(
      props.mode === "featured" ? props.nextSteps : undefined,
      features,
      selectedFeatures,
    );
    const mod = steps[0]?.module ?? effectiveManifest?.requires?.[0]?.module;
    if (!mod) return;
    let target = `/${mod}`;
    try {
      const pinned = (effectiveManifest?.saved_views ?? []).find(
        (v) => v.pinned && v.entity_kind.startsWith(`${mod}:`),
      );
      if (pinned) {
        const res = await api.listSavedViews(slug, pinned.entity_kind);
        const match = res.items.find((v) => v.name === pinned.name);
        if (match) target = `/${mod}?view=${match.id}`;
      }
    } catch {
      /* quiet: a read for a nicer landing page; the plain module page is fine */
    }
    onClose();
    navigate(target);
  }

  // Field-def collision → offer to SUPERSEDE the conflicting installed
  // bundle(s): "Replace Yarn Stash?". On OK, uninstall them (their fields/views
  // go; the user's items stay) so the new bundle can take over. Returns true if
  // the user approved a removal (caller should retry the install), false if it
  // can't be auto-resolved (module/workspace-owned fields) or the user declined.
  async function offerSupersede(e: ApiError): Promise<boolean> {
    const conflicts =
      (e.details as { conflicts?: Array<{ owned_by?: string }> } | undefined)?.conflicts ?? [];
    const bundleNames = [
      ...new Set(
        conflicts
          .map((c) => c.owned_by ?? "")
          .filter((o) => o.startsWith("bundle:"))
          .map((o) => o.slice("bundle:".length)),
      ),
    ];
    if (bundleNames.length === 0) {
      toast.error(errorSentence(e)); // module/workspace-owned fields — can't auto-replace
      return false;
    }
    const list = bundleNames.join(", ");
    const plural = bundleNames.length > 1;
    const ok = await confirm({
      title: `Replace ${plural ? "these bundles" : `"${list}"`}?`,
      message: `${list} already ${plural ? "provide" : "provides"} some of these fields. Replace ${
        plural ? "them" : "it"
      } with "${name}"? This removes ${plural ? "their" : "its"} fields, views and automations. Your items (parts, etc.) stay.`,
      confirmLabel: `Replace & install`,
      destructive: true,
    });
    if (!ok) return false;
    // Map the conflicting names → installed bundle ids and uninstall them.
    const installed = await api.listBundles(slug).catch(() => ({ items: [] }));
    const toRemove = installed.items.filter((b) => bundleNames.includes(b.name));
    for (const b of toRemove) {
      await changeWorkspaceShape(qc, slug, () => api.uninstallBundle(slug, b.id)).catch(() => {});
    }
    return true;
  }

  async function handleInstall() {
    if (!manifest) return;
    // Locked (update on an installed bundle): send the STORED enabled set, not
    // the checkbox state — if the user clicks Update before the bundle-detail
    // query lands, selectedFeatures still holds manifest defaults, and sending
    // those would silently change the installation mid-update.
    // On a locked update: what is installed, plus anything the person ticked in
    // this dialog. Never the new manifest's defaults - a version that adds a
    // feature must ASK, and an unanswered question means no.
    const enabledFeatures = featuresLocked
      ? [...new Set([...(detail.data?.bundle.enabled_features ?? []), ...[...selectedFeatures].filter(isNewToYou)])]
      : [...selectedFeatures];
    // On an update, the answer picked for each conflicting item in the view
    // above the button; an item left alone goes with its default.
    const resolutions = isUpdate ? resolutionsFor(conflicts, picked) : [];
    let confirmEnable = false;
    // Up to a few passes: enable-modules confirm, then collision-supersede,
    // then the clean install. Each handled error sets up the next retry.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await install.mutateAsync({ manifest, confirm: confirmEnable, enabledFeatures, resolutions, ...(isUpdate ? {} : { nounChoices }) });
        if (onInstalledCb) {
          await onInstalledCb(r);
          onClose();
        } else {
          await landAfterInstall();
        }
        return;
      } catch (e) {
        if (!(e instanceof ApiError)) return;
        if (e.code === "needs_enable") {
          const additions = (e.details as { needs_enable?: string[] } | undefined)?.needs_enable ?? [];
          if (!await confirm({
            title: "Turn on what's needed?",
            message: `This setup turns on ${additions.map((name) => moduleNames[name] ?? name).join(", ")}. Your existing records stay as they are.`,
            confirmLabel: "Turn on and install",
          })) return;
          confirmEnable = true;
          continue;
        }
        if (e.code === "field_def_collision") {
          const handled = await offerSupersede(e);
          if (!handled) return;
          continue; // conflicting bundle(s) removed — retry install
        }
        return; // any other error was already toasted by the mutation's onError
      }
    }
  }

  // For installed: wires + field defs come from the server (live state).
  // For featured: we render the manifest's declared wires + field defs
  // so the user can see EXACTLY what installing will do.
  const wires =
    props.mode === "installed"
      ? (detail.data?.wires ?? []).map((w) => ({
          id: w.id,
          source_kind: w.source_kind,
          action_id: w.action_id,
          trigger_type: w.trigger_type,
          trigger_event: w.trigger_event,
          template: w.template,
        }))
      : (effectiveManifest?.wires ?? []).map((w, i) => ({
          id: `preview-${i}`,
          source_kind: w.source_kind,
          action_id: w.action_id,
          trigger_type: w.trigger_type ?? "user-invoked",
          trigger_event: w.trigger_event ?? null,
          template: w.template ?? null,
        }));

  const fieldDefs =
    props.mode === "installed"
      ? (detail.data?.field_defs ?? []).map((f) => ({
          id: f.id,
          entity_kind: f.entity_kind,
          name: f.name,
          display_label: f.display_label,
          type: f.type,
        }))
      : (effectiveManifest?.field_defs ?? []).map((f, i) => ({
          id: `preview-${i}`,
          entity_kind: f.entity_kind,
          name: f.name,
          display_label: f.display_label,
          type: f.type,
        }));

  const readme = manifest?.readme_md;
  const screenshots = manifest?.screenshots ?? [];
  const requires = effectiveManifest?.requires ?? [];
  const providesLens = manifest?.provides_lens;

  function downloadManifest() {
    if (!effectiveManifest) return;
    const blob = new Blob([JSON.stringify({ manifest: effectiveManifest }, null, 2)], {
      type: "application/json",
    });
    downloadBlob(blob, `${externalId || "bundle"}.json`);
    toast.info("Manifest downloaded.");
  }

  // The identifier and version are what a package manager wants, not what a
  // person choosing a starter wants, so on a fresh install the dialog leads
  // with plain words and keeps `cobblr.groceries · v0.10.2` behind details.
  const technicalSubtitle = `${externalId}${version ? ` · v${version}` : ""}${
    author ? ` · by ${author}` : ""
  }`;
  const subtitle = isFreshInstall ? (author ? `a ready-made setup, by ${author}` : "a ready-made setup") : technicalSubtitle;
  const titlePrefix =
    props.mode === "featured" && props.glyph ? `${props.glyph} ` : "";

  // Post-install guided steps: the bundle's declared next_steps, else one "go
  // to" link per required DOMAIN module (core-* plumbing filtered). Shared with
  // the persisted dashboard setup card via deriveNextSteps so they agree. For an
  // installed bundle we re-derive from its stored manifest + the embedded
  // flagship's base next_steps (the registry drops the web-only next_steps).
  const installedManifest = props.mode === "installed" ? detail.data?.bundle.manifest : undefined;
  const installedBaseNextSteps =
    props.mode === "installed"
      ? FEATURED_BUNDLES.find((b) => b.manifest.id === props.bundle.external_id)?.next_steps
      : undefined;
  const allNextSteps: BundleNextStep[] =
    props.mode === "featured" && props.manifest
      ? deriveNextSteps(props.manifest, props.nextSteps, selectedFeatures)
      : installedManifest
        ? deriveNextSteps(installedManifest, installedBaseNextSteps, selectedFeatures)
        : [...new Set(requires.map((r) => r.module))]
            .filter((m) => !m.startsWith("core-"))
            .map((m) => ({
              label: `Go to ${m.charAt(0).toUpperCase() + m.slice(1)}`,
              module: m,
            }));
  const nextSteps = allNextSteps.filter((s) => doorLeadsSomewhere(s.path, discord.data));

  // Navigate to a step's target: an explicit `path` (e.g. an instance route
  // "/instances/yarn/items") wins, else the module's own route.
  function goTo(target: string) {
    setJustInstalled(null);
    onClose();
    navigate(target.startsWith("/") ? target : `/${target}`);
  }

  // Just installed → the "what's next" panel instead of the closed modal.
  if (justInstalled) {
    return (
      <Modal open={open} onClose={onClose} title={`${titlePrefix}${name}`} subtitle="installed" size="lg">
        <div className="space-y-5">
          <div className="flex items-start gap-3">
            <CheckCircle2 size={22} className="text-moss-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-medium text-content dark:text-mortar-100">{name} is set up.</div>
              <div className="text-sm text-faint dark:text-slate-400 mt-0.5">
                {justInstalled.reopened ? (
                  "Here's where to start:"
                ) : justInstalled.installed ? (
                  // The shared wording, which says the thing no screen can
                  // show: what the install put in the menu, or that a bundle
                  // skinning a module adds no nav entry at all.
                  <>{installHeadline(justInstalled.installed, moduleNames)} Here's where to start:</>
                ) : (
                  <>
                    Added {justInstalled.field_defs} field{justInstalled.field_defs === 1 ? "" : "s"}
                    {justInstalled.wires > 0
                      ? ` and ${justInstalled.wires} automation${justInstalled.wires === 1 ? "" : "s"}`
                      : ""}
                    . Here's where to start:
                  </>
                )}
              </div>
            </div>
          </div>
          {justInstalled.installed && !justInstalled.reopened && (
            <ul className="space-y-1.5 rounded-lg border border-line dark:border-slate-700 bg-subtle/40 dark:bg-slate-800/40 p-3">
              {installChanges(justInstalled.installed, moduleNames).map((c, i) => (
                <li key={i} className="flex items-center gap-2 text-sm text-content dark:text-mortar-200">
                  <span className="flex-1 min-w-0">{c.text}</span>
                  {c.href && (
                    <button
                      type="button"
                      onClick={() => goTo(c.href!)}
                      className="shrink-0 text-xs text-accent hover:underline"
                    >
                      {c.linkLabel}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {nextSteps.length > 0 && (
            <ul className="space-y-2">
              {nextSteps.map((s, i) => (
                <li key={i}>
                  <button
                    type="button"
                    onClick={() => goTo(s.path ?? s.module)}
                    className="w-full text-left rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4 flex items-center gap-3 hover:border-cobble-300 dark:hover:border-cobble-700 transition group"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-content dark:text-mortar-100">{s.label}</div>
                      {s.hint && (
                        <div className="text-xs text-faint dark:text-slate-400 mt-0.5">{s.hint}</div>
                      )}
                    </div>
                    <ArrowRight size={16} className="text-faint group-hover:text-accent transition shrink-0" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end pt-3 border-t border-line dark:border-slate-700">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
            >
              I'll explore on my own
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open={open} onClose={onClose} title={`${titlePrefix}${name}`} subtitle={subtitle} size="lg">
      <div className="space-y-5">
        {updatePreview.data?.errors.filter((e) => e.code.includes("action_group")).map((e) => <p key={e.path + e.code} role="alert" className="text-sm text-ember-600 dark:text-ember-400">{e.message}</p>)}
        <RemoveBundleDialog
          slug={slug}
          bundle={removing && uninstallId ? { id: uninstallId, name } : null}
          onClose={() => setRemoving(false)}
          onRemoved={onClose}
        />
        {props.mode === "featured" && props.blurb && (
          <p className="text-sm text-content dark:text-mortar-200 italic">
            {props.blurb}
          </p>
        )}
        {/* What you can do first, before anything about how it is built. The
            2026-09-13 blank-account review met the wire and field counts and the
            package ids ahead of any plain sentence; the next steps the dialog already shows AFTER
            install are the plain answer, so the first of them leads here. */}
        {isFreshInstall && nextSteps.length > 0 && (
          <p className="text-sm text-content dark:text-mortar-200" data-testid="first-thing">
            <span className="font-medium">First thing you can do:</span> {nextSteps[0]!.label.replace(/^./, (c) => c.toLowerCase())}.
          </p>
        )}
        {/* Skip the description when it just repeats the blurb — several featured
            entries set both to the same string, which rendered the paragraph
            twice. */}
        {description && description.trim() !== (props.mode === "featured" ? props.blurb?.trim() : undefined) && (
          <p className="text-sm text-content dark:text-mortar-200">{description}</p>
        )}

        {/* Re-open the post-install "where to start" guide from an installed
            bundle (the author: "once I navigated away I could never find it again"). */}
        {props.mode === "installed" && nextSteps.length > 0 && (
          <button
            type="button"
            onClick={() => setJustInstalled({ wires: 0, field_defs: 0, reopened: true })}
            className="w-full text-left rounded-md border border-cobble-300 dark:border-cobble-700 bg-cobble-50 dark:bg-cobble-900/30 px-3 py-2.5 flex items-center gap-2 hover:border-cobble-400 transition group"
          >
            <Compass size={15} className="text-accent shrink-0" />
            <span className="text-sm font-medium text-content dark:text-mortar-100">Where to start</span>
            <span className="text-xs text-faint dark:text-slate-400"> - jump into what this set up</span>
            <div className="flex-1" />
            <ArrowRight size={15} className="text-faint group-hover:text-accent transition shrink-0" />
          </button>
        )}

        {/* The decisions first: an update that would overwrite something the
            person customised says what, side by side, before anything else. */}
        {isUpdate && conflicts.length > 0 && (
          <BundleUpdateConflicts
            conflicts={conflicts}
            picked={picked}
            onPick={(key, choice) => setPicked((p) => ({ ...p, [key]: choice }))}
            tableName={(kind) =>
              manifest?.provides_instances?.find((i) => `${i.instance_name}:item` === kind)?.display_name ?? null
            }
          />
        )}

        {/* What's new: on an update, every release between the installed
            version and this one, newest first. Hidden on a fresh install
            (noise for a first-time user). */}
        {!isFreshInstall && releaseNotes.length > 0 && (
          <div
            data-testid="release-notes"
            className={
              "rounded-md border p-3 space-y-2.5 " +
              (isUpdate
                ? "border-cobble-400 dark:border-cobble-600 bg-cobble-50 dark:bg-cobble-900/30"
                : "border-line dark:border-slate-700 bg-subtle/50 dark:bg-slate-800/40")
            }
          >
            {isUpdate && (
              <div className="text-[10px] uppercase tracking-widest text-accent">
                what's new since v{installedVersion}
              </div>
            )}
            {releaseNotes.map((r) => (
              <div key={r.version}>
                <div className="flex items-baseline gap-2 mb-0.5">
                  <span className="text-xs font-mono font-medium text-content dark:text-mortar-100">v{r.version}</span>
                  {r.released_at && (
                    <span className="text-[10px] font-mono text-faint dark:text-slate-500">
                      {releaseDay(r.released_at)}
                    </span>
                  )}
                </div>
                <p className="text-sm text-content dark:text-mortar-200 whitespace-pre-line">{r.notes}</p>
              </div>
            ))}
          </div>
        )}
        {/* A manifest from before per-version notes carries one changelog
            string with no version of its own. Its date is shown and it is
            never titled as the offered version's notes, which it may not be. */}
        {!isFreshInstall && releaseNotes.length === 0 && manifest?.changelog && (
          <div className="rounded-md border border-line dark:border-slate-700 bg-subtle/50 dark:bg-slate-800/40 p-3">
            <div className="flex items-baseline gap-2 mb-1">
              <span className="text-[10px] uppercase tracking-widest text-accent">release notes</span>
              {manifest.released_at && (
                <span className="text-[10px] font-mono text-faint dark:text-slate-500">
                  {releaseDay(manifest.released_at)}
                </span>
              )}
            </div>
            <p className="text-sm text-content dark:text-mortar-200 whitespace-pre-line">{manifest.changelog}</p>
          </div>
        )}

        {/* Update diff — what this version CONCRETELY changes vs what's
            installed (field/wire/view level), not just a changelog sentence. */}
        {updateDiff && (
          <div className="rounded-md border border-line dark:border-slate-700 bg-subtle/50 dark:bg-slate-800/40 p-3 space-y-1.5">
            <div className="text-[10px] uppercase tracking-widest text-accent">
              what this update changes
            </div>
            {updateDiff.fields.added.length > 0 && (
              <div className="text-sm text-content dark:text-mortar-200">
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">+ fields:</span>{" "}
                {updateDiff.fields.added.join(", ")}
              </div>
            )}
            {updateDiff.fields.changed.length > 0 && (
              <div className="text-sm text-content dark:text-mortar-200">
                <span className="text-amber-600 dark:text-amber-400 font-medium">± fields:</span>{" "}
                {updateDiff.fields.changed.join(", ")}
              </div>
            )}
            {updateDiff.fields.removed.length > 0 && (
              <div className="text-sm text-content dark:text-mortar-200">
                <span className="text-ember-600 dark:text-ember-400 font-medium">− fields:</span>{" "}
                {updateDiff.fields.removed.join(", ")}
              </div>
            )}
            {updateDiff.wires.added.length > 0 && (
              <div className="text-sm text-content dark:text-mortar-200">
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">+ wires:</span>{" "}
                {updateDiff.wires.added.join(", ")}
              </div>
            )}
            {updateDiff.wires.removed.length > 0 && (
              <div className="text-sm text-content dark:text-mortar-200">
                <span className="text-ember-600 dark:text-ember-400 font-medium">− wires:</span>{" "}
                {updateDiff.wires.removed.join(", ")}
              </div>
            )}
            {(updateDiff.views.added.length > 0 || updateDiff.views.removed.length > 0) && (
              <div className="text-sm text-content dark:text-mortar-200">
                <span className="font-medium">views:</span>{" "}
                {[...updateDiff.views.added.map((v) => `+ ${v}`), ...updateDiff.views.removed.map((v) => `− ${v}`)].join(", ")}
              </div>
            )}
          </div>
        )}

        {/* Version history — restore any previously-installed version. The
            restore itself snapshots the current state, so it's also undoable. */}
        {(props.mode === "installed" || isUpdate) && (history.data?.items?.length ?? 0) > 0 && (
          <Section title={`version history (${history.data!.items.length})`}>
            <ul className="space-y-1.5">
              {history.data!.items.map((h) => (
                <li key={h.id} className="flex items-center gap-2 text-sm">
                  <span className="font-mono text-xs text-content dark:text-mortar-100 shrink-0">v{h.version}</span>
                  <span className="text-xs text-faint dark:text-slate-500 shrink-0">
                    {h.reason === "replaced" ? "replaced" : "uninstalled"} ·{" "}
                    {new Date(h.created_at).toLocaleDateString()}
                  </span>
                  <span className="text-xs text-faint dark:text-slate-500 flex-1 min-w-0 truncate">
                    {h.counts.field_defs} fields · {h.counts.wires} wires
                    {h.counts.instances ? ` · ${h.counts.instances} tracker${h.counts.instances === 1 ? "" : "s"}` : ""}
                  </span>
                  <button
                    type="button"
                    disabled={revertMut.isPending}
                    onClick={() => revertMut.mutate(h.id)}
                    className="shrink-0 rounded border border-line dark:border-slate-600 px-2 py-0.5 text-xs text-content dark:text-mortar-100 hover:border-accent hover:text-accent transition disabled:opacity-50"
                  >
                    {revertMut.isPending ? "Restoring…" : "Restore"}
                  </button>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {screenshots.length > 0 && (
          <div className="flex gap-2 overflow-x-auto pb-1">
            {screenshots.map((src, i) => (
              <img
                key={i}
                src={src}
                alt={`${name} screenshot ${i + 1}`}
                className="h-32 rounded-md border border-line dark:border-slate-700 object-cover shrink-0"
                loading="lazy"
              />
            ))}
          </div>
        )}

        {readme && (
          <Section title="walkthrough">
            <div className="prose prose-sm dark:prose-invert max-w-none text-content dark:text-mortar-100">
              <MarkdownText>{readme}</MarkdownText>
            </div>
          </Section>
        )}

        {props.mode === "featured" && !isUpdate && nounOffers.length > 0 && (
          <Section title="what do you call these?">
            <div className="space-y-3" data-testid="noun-question">
              {nounOffers.map((o) => {
                // A table named for its own word ("{{Nouns}}": Supplies, or
                // Notions) reads in the word in force, never the template.
                const table = fillNoun(o.table, chosenNoun(o.offer, nounChoices[o.instance] ? { singular: nounChoices[o.instance] } : null));
                return (
                <div key={o.instance}>
                  <p className="text-sm text-content dark:text-mortar-100 mb-1.5">
                    {o.of === "unit" ? `Your ${table.toLowerCase()} is counted in` : `One thing in ${table} is a`}
                  </p>
                  <NounChoiceButtons
                    offer={o.offer}
                    current={nounChoices[o.instance] ?? null}
                    label={`What do you call these in ${table}?`}
                    onPick={(w) => setNounChoices((c) => ({ ...c, [o.instance]: w }))}
                  />
                </div>
                );
              })}
              <p className="text-xs text-faint">Every label says the word you pick. You can change it later in the table's settings.</p>
            </div>
          </Section>
        )}

        {features && features.length > 0 && (
          <Section title={props.mode === "installed" ? "features" : featuresLocked ? "your features" : "optional features"}>
            <p className="text-xs text-faint dark:text-slate-400 mb-2">
              {props.mode === "installed"
                ? "Turn features on or off, then save. What you have already recorded stays; only the fields, views and automations this bundle adds change."
                : featuresLocked
                  ? "Updating keeps this setup exactly as it is. Anything marked new is off unless you turn it on here. To change what's already installed, open this bundle from the Bundles page and edit its features there."
                  : "The basics are always included. Turn on what you want, and the fields, views and modules below update to match. You can change these after installing, from this bundle's page."}
            </p>
            <ul className="space-y-1.5">
              {features.map((f) => {
                const on = selectedFeatures.has(f.key);
                // A locked update still lets you tick something NEW. Locking
                // that too would mean the only way to see a new feature is to
                // go somewhere else afterwards, which is how it gets missed.
                const fresh = isNewToYou(f.key);
                const frozen = featuresLocked && !fresh;
                return (
                  <li key={f.key}>
                    <label
                      className={
                        "flex items-start gap-3 rounded-md border p-3 transition " +
                        (frozen ? "cursor-default opacity-60 " : "cursor-pointer ") +
                        (on
                          ? "border-cobble-500 dark:border-cobble-500 bg-cobble-50 dark:bg-cobble-900/30"
                          : "border-line dark:border-slate-700 bg-surface dark:bg-slate-900" +
                            (frozen ? "" : " hover:border-cobble-300 dark:hover:border-cobble-700"))
                      }
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={frozen}
                        onChange={() => toggleFeature(f.key)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-cobble-600 disabled:cursor-default"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-content dark:text-mortar-100">
                          {f.question ?? f.name}
                          {fresh && (
                            <span className="ml-2 align-middle text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-cobble-100 dark:bg-cobble-900/50 text-cobble-700 dark:text-cobble-300">
                              new
                            </span>
                          )}
                        </div>
                        {f.description && (
                          <div className="text-xs text-muted dark:text-slate-300 mt-0.5">{f.description}</div>
                        )}
                      </div>
                    </label>
                  </li>
                );
              })}
            </ul>
            {props.mode === "installed" &&
              (() => {
                const current = new Set(detail.data?.bundle.enabled_features ?? []);
                const dirty =
                  current.size !== selectedFeatures.size ||
                  [...selectedFeatures].some((k) => !current.has(k));
                return (
                  <div className="mt-3 flex justify-end">
                    <button
                      type="button"
                      onClick={() => saveFeatures.mutate()}
                      disabled={!dirty || saveFeatures.isPending}
                      className="text-xs font-medium px-3 py-1.5 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white transition disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {saveFeatures.isPending ? "Saving…" : "Save feature changes"}
                    </button>
                  </div>
                );
              })()}
          </Section>
        )}

        {/* Technical details — collapsed for novices. The always-visible header
            row is the required modules; the toggle on its left expands the
            wires + custom fields + raw manifest. */}
        <div className="rounded-md border border-line dark:border-slate-700">
          <button
            type="button"
            onClick={() => setShowTech((v) => !v)}
            className="w-full px-3 py-2.5 text-left hover:bg-subtle/60 dark:hover:bg-slate-800/40 transition rounded-md"
            aria-expanded={showTech}
          >
            {/* Top line is a single flat row: chevron + label + counts. The
                module chips wrap on their OWN full-width line below — squeezing
                them between the label and counts collapsed them into a tall
                vertical column on phones. */}
            <div className="flex items-center gap-2">
              {showTech ? (
                <ChevronDown size={15} className="text-faint shrink-0" />
              ) : (
                <ChevronRight size={15} className="text-faint shrink-0" />
              )}
              <span className="text-[10px] uppercase tracking-widest text-accent shrink-0">
                {showTech ? "hide details" : "details"}
              </span>
              <div className="flex-1" />
              {/* The default face says what is behind the toggle in words. The
                  counts, the package id and the module ids live inside: they are
                  the plumbing, and the abbreviated counts ahead of any sentence
                  were the thing a first-time person saw (lint:ui-jargon refuses
                  that shape). */}
              {!showTech && (
                <span className="text-xs text-faint dark:text-slate-500 shrink-0">
                  what it is built on
                </span>
              )}
            </div>
          </button>

          {showTech && (
            <div className="border-t border-line dark:border-slate-700 p-3 space-y-4">
              <div className="text-xs text-content dark:text-mortar-200 space-y-1">
                <div>
                  <span className="text-faint dark:text-slate-500">Package </span>
                  <code className="font-mono">{technicalSubtitle}</code>
                </div>
                <div>
                  <span className="text-faint dark:text-slate-500">Built on </span>
                  {requires.length > 0
                    ? requires.map((r) => (
                        <code key={r.module} className="font-mono mr-1.5">
                          {r.module}
                          {r.version ? `@${r.version}` : ""}
                        </code>
                      ))
                    : "no extra modules"}
                </div>
                <div>
                  <span className="text-faint dark:text-slate-500">Adds </span>
                  {fieldDefs.length} field{fieldDefs.length === 1 ? "" : "s"} and {wires.length} automation{wires.length === 1 ? "" : "s"}
                </div>
              </div>
              {providesLens && (
                <div className="text-xs text-content dark:text-mortar-200">
                  Adds a{" "}
                  <strong>{providesLens.display_name ?? providesLens.name}</strong> view
                  under <code className="font-mono">{providesLens.entity_kind}</code>.
                </div>
              )}

              <Section title={`wires (${wires.length})`}>
                {wires.length === 0 ? (
                  <EmptyHint>This bundle doesn't add any wires.</EmptyHint>
                ) : (
                  <ul className="space-y-1.5">
                    {wires.map((w) => (
                      <li
                        key={w.id}
                        className="rounded-md border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-2 text-xs"
                      >
                        <div className="flex items-baseline gap-2 flex-wrap">
                          <code className="font-mono text-accent dark:text-cobble-300">
                            {w.source_kind}
                          </code>
                          <span className="text-faint">→</span>
                          <code className="font-mono text-accent dark:text-cobble-300">
                            {w.action_id}
                          </code>
                          <span className="text-[10px] font-mono text-faint">
                            ({w.trigger_type}
                            {w.trigger_event ? ` on ${w.trigger_event}` : ""})
                          </span>
                        </div>
                        {w.template && (
                          <div className="mt-1.5 font-mono text-[11px] text-content dark:text-mortar-200 bg-subtle dark:bg-slate-800/70 rounded px-2 py-1 break-all">
                            {w.template}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section title={`custom fields (${fieldDefs.length})`}>
                {fieldDefs.length === 0 ? (
                  <EmptyHint>This bundle doesn't add any custom fields.</EmptyHint>
                ) : (
                  <ul className="space-y-1">
                    {fieldDefs.map((f) => (
                      <li
                        key={f.id}
                        className="flex items-baseline gap-3 text-sm text-content dark:text-mortar-100 py-1 border-b border-line dark:border-slate-700 last:border-0"
                      >
                        <code className="font-mono text-xs text-accent dark:text-cobble-300 w-32 truncate">
                          {f.entity_kind}
                        </code>
                        <code className="font-mono text-xs text-faint w-32 truncate">
                          {f.name}
                        </code>
                        <span className="flex-1">{f.display_label}</span>
                        <span className="text-[10px] uppercase tracking-widest text-faint">
                          {f.type}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              {effectiveManifest && (
                <details className="text-xs">
                  <summary className="uppercase tracking-widest text-[10px] text-faint cursor-pointer">
                    View raw manifest JSON
                  </summary>
                  <pre tabIndex={0} className="mt-2 p-2 rounded bg-subtle dark:bg-slate-800 font-mono text-[11px] overflow-x-auto text-content dark:text-mortar-200 max-h-64">
                    {JSON.stringify(effectiveManifest, null, 2)}
                  </pre>
                </details>
              )}
            </div>
          )}
        </div>

        {/* Footer actions */}
        <div className="flex items-center justify-between pt-3 border-t border-line dark:border-slate-700">
          {props.mode === "installed" ? (
            <button
              onClick={handleUninstall}
              disabled={removing}
              className="text-[10px] uppercase tracking-widest text-faint hover:text-ember-500 transition flex items-center gap-1"
            >
              <Trash2 size={11} /> uninstall bundle
            </button>
          ) : isUpdate ? (
            // Installed, but an older version — offer the update (supersedes).
            <div className="flex items-center gap-2">
              <button
                onClick={() => void handleInstall()}
                // Not before the conflicts are known: an Update pressed first
                // would apply without the person's answers.
                // pending-ok: the preview is on whenever an update is offered, and an update must wait for it
                disabled={!effectiveManifest || install.isPending || updatePreview.isPending || updatePreview.data?.valid === false}
                className="text-xs font-medium px-3 py-1.5 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white transition flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Package size={13} />
                {install.isPending ? "Updating…" : `Update v${installedVersion} → v${version}`}
              </button>
              <button
                onClick={handleUninstall}
                disabled={removing}
                className="text-[10px] uppercase tracking-widest text-faint hover:text-ember-500 transition"
              >
                remove
              </button>
            </div>
          ) : props.alreadyInstalled && uninstallId ? (
            // Marketplace modal, but the user already has this bundle —
            // offer Remove right here instead of making them hunt for the
            // installed-list row.
            <button
              onClick={handleUninstall}
              disabled={removing}
              className="text-xs font-medium px-3 py-1.5 rounded-md bg-ember-600 hover:bg-ember-700 text-white transition flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Trash2 size={13} />
              Remove bundle
            </button>
          ) : (
            <button
              onClick={() => void handleInstall()}
              // pending-ok: the preview is on whenever record actions arrive, and installing them must wait for it
              disabled={
                !effectiveManifest || install.isPending || props.alreadyInstalled === true || (!!incomingManifest?.record_actions && (updatePreview.isPending || updatePreview.data?.valid === false))
              }
              className="text-xs font-medium px-3 py-1.5 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white transition flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Package size={13} />
              {props.alreadyInstalled
                ? "Already installed"
                : install.isPending
                  ? "Installing…"
                  : "Install bundle"}
            </button>
          )}
          <div className="flex items-center gap-2">
            <button
              onClick={downloadManifest}
              disabled={!effectiveManifest}
              className="text-[10px] uppercase tracking-widest text-muted hover:text-accent transition flex items-center gap-1"
              title="Download the manifest JSON"
            >
              <Download size={11} /> download
            </button>
            <button
              onClick={onClose}
              className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-widest text-accent mb-2">
        {title}
      </div>
      {children}
    </div>
  );
}

function EmptyHint({ children }: { children: React.ReactNode }) {
  return <div className="text-xs text-faint italic">{children}</div>;
}
