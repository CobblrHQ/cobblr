// Capture-first onboarding — quickstart.
//
// A brand-new workspace lands the user in CAPTURE, not the builder: scan
// something or write something down, with ZERO structure set up. core-scan's
// matchmaker routes each capture against the flagship-bundle MENU below (the
// shapes the workspace could BECOME), extracting fields into each bundle's
// shape and stamping the capture with the bundle it fits. When captures
// cluster, the user materializes one — install the bundle + batch-commit the
// pending captures onto the now-real table. See
// docs/design-decisions/capture-first-onboarding.md.

import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.js";
import { requireRole } from "../auth/capability.js";
import { withTenant } from "../middleware/tenant.js";
import { validateBundle, applyValidatedBundle } from "./bundles.js";
import {
  bundleMenuField,
  flagshipBundleMenu,
  flagshipBundleTargetFor,
  flagshipBundleTargets,
  getFlagshipManifest,
  listFlagshipManifests,
  requiredModulesOf,
  type BundleMenuEntry,
  type BundleMenuField,
} from "../lib/flagship-bundles.js";
import { bundleInstallSummary } from "../lib/bundle-install-summary.js";
import { meta } from "../db/meta.js";
import { resolveFieldDefsForKind } from "../platform/field-defs.js";
import { currentBundleId, humaniseBundleId } from "../lib/bundle-aliases.js";
import { canonicalModuleName, getEntry } from "../modules/registry.js";
import { getInstance } from "../platform/instances.js";
import { runSerialised } from "../platform/exclusive.js";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { refusalOf } from "@cobblr/platform-contract/self-call-refusal";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";

export const quickstartRouter = Router({ mergeParams: true });

const INTERNAL_API = selfOrigin();

function bearerOf(req: { headers: Record<string, unknown> }): string | null {
  const h = req.headers["authorization"];
  if (typeof h === "string" && h.toLowerCase().startsWith("bearer ")) return h.slice(7);
  return null;
}

/** One pending capture as core-scan returns it. */
interface InboxItem {
  id: string;
  status: string;
  /** Where the row goes, as its card says: the one destination the inbox
   *  answer carries (core-scan services/destination.ts, #3618). */
  resolved_destination?: { module: string; instance: string | null; kind: string | null; label: string | null; bundle_external_id: string | null } | null;
  suggested_name?: string | null;
  suggested_candidates?: Array<{
    bundle_external_id?: string;
    module?: string;
    instance?: string | null;
    kind?: string;
    name?: string;
    quantity?: number;
    fields?: Record<string, unknown>;
  }> | null;
}

/** Every pending capture, page by page. One page (the list's default 50) used
 *  to be read as all of them, so "pending_total" said 50 of 78 and "file all"
 *  filed the first page (#3598). */
async function fetchPendingInbox(baseUrl: string, slug: string, token: string): Promise<InboxItem[]> {
  const all: InboxItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const q: string = `status=pending&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await apiFetch(`${baseUrl}/api/v1/orgs/${slug}/modules/core-scan/inbox?${q}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) break;
    const body = (await res.json()) as { items?: InboxItem[]; next_cursor?: string | null } | InboxItem[];
    const items = Array.isArray(body) ? body : (body.items ?? []);
    all.push(...items);
    cursor = Array.isArray(body) ? null : (body.next_cursor ?? null);
    if (!cursor) break;
  }
  return all.filter((i) => i.status !== "resolved");
}

// ── GET /bundle-menu ─────────────────────────────────────────────────────────
// The flagship menu, shaped like core-scan's ScanMenuEntry (+ bundle_external_id).
// core-scan fetches this and merges it with the workspace's live instances so a
// capture on a blank workspace still routes + extracts fields.
quickstartRouter.get("/bundle-menu", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    // A locked managed app has ONE shape and no marketplace. Offering the
    // catalog here put an "Install & add" door on a Home app's scan card (a
    // phone was offered the Groceries bundle, 2026-09-02): every consumer of
    // this menu inherits the rule by getting nothing to merge.
    const org = await meta.selectFrom("orgs").select("app_mode").where("id", "=", req.tenant!.org.id).executeTakeFirst();
    if (org?.app_mode) {
      res.json({ items: [] });
      return;
    }
    const items = flagshipBundleMenu().filter((e) => canInstallHere(e.bundle_external_id));
    // Merge in the workspace's TRAIT-SCOPED fields ("Acquired from" on everything
    // physical). A not-yet-installed bundle's items don't exist as a kind yet, so
    // the resolver can't reach them directly — but they WILL inherit their
    // module's primary kind (assets:asset / inventory:part / machines:machine, all
    // physical), so a physical-scoped field applies. Without this, a field scoped
    // to "all physical items" was invisible on every scan routed to an uninstalled
    // bundle (Home Inventory, etc.): the bundle menu is static manifest fields and
    // knows nothing about workspace field defs. A workspace with no scoped fields
    // adds nothing (one resolve per base kind, all empty).
    await mergeScopedFieldsIntoBundleMenu(req.tenant!.org.id, items);
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

/** Whether this server has every module the bundle needs. An app that can only
 *  fail to install is never offered on a scan (#10073). */
function canInstallHere(bundleId: string): boolean {
  return requiredModulesOf(bundleId).every((m) => {
    const entry = getEntry(canonicalModuleName(m));
    return !!entry && !entry.manifest.retirement;
  });
}

/** For each bundle-menu entry, append the workspace's trait-scoped field defs that
 *  the entry's items will inherit once installed — resolved against the entry
 *  module's PRIMARY kind (the base its instance is skinned from). Dedups by name,
 *  never overrides a field the bundle already declares. Mutates `items`. */
async function mergeScopedFieldsIntoBundleMenu(
  orgId: string,
  items: BundleMenuEntry[],
): Promise<void> {
  const primaries = await meta
    .selectFrom("entity_kinds")
    .select(["module_name", "id"])
    .where("is_primary", "=", true)
    .execute();
  const primaryByModule = new Map(primaries.map((k) => [k.module_name, k.id]));

  const scopedByBase = new Map<string, BundleMenuField[]>();
  const scopedFor = async (module: string): Promise<BundleMenuField[]> => {
    const base = primaryByModule.get(module);
    if (!base) return [];
    const cached = scopedByBase.get(base);
    if (cached) return cached;
    const defs = await resolveFieldDefsForKind(orgId, base);
    const scoped: BundleMenuField[] = defs
      .filter((d) => d.scope && d.type !== "computed")
      .map((d) => bundleMenuField(d as unknown as Record<string, unknown>));
    scopedByBase.set(base, scoped);
    return scoped;
  };

  for (const it of items) {
    const extra = await scopedFor(it.module);
    if (extra.length === 0) continue;
    const have = new Set(it.fields.map((f) => f.name));
    it.fields.push(...extra.filter((f) => !have.has(f.name)));
  }
}

// ── GET /quickstart ──────────────────────────────────────────────────────────
// Pending captures grouped by the bundle they fit — "These look like yarn (3)".
quickstartRouter.get("/", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const token = bearerOf(req);
    if (!token) {
      res.status(401).json({ error: { code: "no_auth", message: "Bearer token required" } });
      return;
    }
    const baseUrl = INTERNAL_API;
    const items = await fetchPendingInbox(baseUrl, req.tenant!.org.slug, token);
    const menu = flagshipBundleMenu();
    const labelOf = new Map(menu.map((m) => [m.bundle_external_id, { label: m.label, noun: m.noun }]));
    // A capture's top candidate can be an EXTENDED (or even demoted) bundle —
    // installable, but not in the suggested per-scan menu, so labelOf misses it
    // and the raw id ("cobblr.flagship.medications") would leak into the card.
    // Resolve the display name from the FULL manifest set (unfiltered) so no id
    // ever surfaces, whatever tier matched.
    const nameOf = new Map(
      listFlagshipManifests("all").map((m) => [String(m.id), String(m.name ?? m.id)]),
    );

    const groups = new Map<string, { count: number; samples: string[] }>();
    for (const it of items) {
      const top = (it.suggested_candidates ?? [])[0];
      // A capture records its matched bundle inside a jsonb blob, which the
      // 2026-08-09 id-rename migration did not reach (it rewrote the columns).
      // So a capture taken before the rename still names a retired id, and both
      // halves of this card then break: no manifest answers to it, so the label
      // fell through to the raw id ("6 look like cobblr.flagship.food-cluster —
      // install"), and the install button it renders would target a bundle that
      // no longer exists. Resolving here fixes the label AND the action, for
      // every workspace, without rewriting anyone's jsonb.
      // Grouped by the row's one destination, the card's and the scanner
      // queue's, never by the raw top route (#3618).
      const dest = it.resolved_destination ?? top;
      const bid = dest?.bundle_external_id ? currentBundleId(dest.bundle_external_id) : undefined;
      if (!bid) continue;
      const g = groups.get(bid) ?? { count: 0, samples: [] };
      g.count += 1;
      const nm = top?.name || it.suggested_name;
      if (nm && g.samples.length < 4) g.samples.push(nm);
      groups.set(bid, g);
    }
    const suggestions = [...groups.entries()]
      .map(([bundle_external_id, g]) => ({
        bundle_external_id,
        // Last resort is a HUMANISED id, never the id itself. Aliasing above
        // means a rename no longer lands here, but a bundle that is genuinely
        // unknown to this build (an extension, a rolled-back catalog) still
        // must not put "cobblr.flagship.x-y" in front of a user.
        bundle_name:
          labelOf.get(bundle_external_id)?.label ??
          nameOf.get(bundle_external_id) ??
          humaniseBundleId(bundle_external_id),
        noun: labelOf.get(bundle_external_id)?.noun ?? "item",
        count: g.count,
        sample_names: g.samples,
      }))
      .sort((a, b) => b.count - a.count);

    res.json({ pending_total: items.length, suggestions });
  } catch (err) {
    next(err);
  }
});

// ── POST /materialize ────────────────────────────────────────────────────────
// Install the flagship bundle (registers modules + fields + instances) then
// batch-commit every pending capture that fits it onto the now-real table.
const MaterializeBody = z.object({
  bundle_external_id: z.string().min(1).max(200),
  /** Limit to specific captures; omitted → all pending that fit this bundle. */
  item_ids: z.array(z.string().uuid()).optional(),
  /** The bundle was already installed by the caller (e.g. the feature-picker
   *  modal, which lets the user choose optional capabilities). Skip the
   *  install step and only commit the matching captures onto its tables. */
  skip_install: z.boolean().optional(),
  /** The install is IMPLIED by filing, not asked for: refuse (409
   *  `bundle_removed`) when the workspace uninstalled this bundle and has not
   *  put it back. A filing door must not quietly reinstall an app somebody
   *  took out; the card's explicit Install & add leaves this off. */
  unless_removed: z.boolean().optional(),
  /** Which of the bundle's lists the caller is filing into. The answer names
   *  THAT list (the child, when it is the definitions half of a pair): an app
   *  that makes nine lists used to answer with its first, so a pack of
   *  resistors was sent to Tested Boards (#10073). Left out, the first one. */
  instance: z.string().max(120).nullish(),
});

/** The workspace uninstalled `externalId` and has not reinstalled it: its
 *  newest snapshot says "uninstalled" and no bundle row stands. */
async function removedByWorkspace(orgId: string, externalId: string): Promise<boolean> {
  const installed = await meta.selectFrom("bundles").select("external_id").where("org_id", "=", orgId).where("external_id", "=", externalId).executeTakeFirst();
  if (installed) return false;
  const last = await meta
    .selectFrom("bundle_snapshots")
    .select("reason")
    .where("org_id", "=", orgId)
    .where("external_id", "=", externalId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return last?.reason === "uninstalled";
}

/** Why an app could not be set up, for the person who pressed Add. */
function cannotSetUp(bundleId: string, errors: ReadonlyArray<{ code?: string; message: string }>): string {
  const lacks = errors.some((e) => e.code === "unknown_module" || e.code === "module_retired");
  const why = lacks ? "it needs a part this server does not have." : errors[0]?.message;
  return `${humaniseBundleId(bundleId)} cannot be set up here${why ? `: ${why}` : "."}`;
}

// The install half is platform:install-bundle; the filing half, the captures
// waiting in the scan inbox, is the assistant's cobblr_file_inbox_items.
// AI-ACTION: platform:install-bundle
quickstartRouter.post("/materialize", requireAuth, withTenant, async (req, res, next) => {
  try {
    // Changes workspace composition (enables modules, adds fields): the install's own gate.
    if (!(await requireCapability(req, res, "platform:install-bundle"))) return;
    const parsed = MaterializeBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    const token = bearerOf(req);
    if (!token) {
      res.status(401).json({ error: { code: "no_auth", message: "Bearer token required" } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const slug = req.tenant!.org.slug;
    const baseUrl = INTERNAL_API;
    // A capture taken before a bundle was renamed still names the retired id
    // (bundle-aliases.ts); every caller installs the bundle it became.
    const bundleId = currentBundleId(parsed.data.bundle_external_id);

    const manifest = await getFlagshipManifest(bundleId);
    if (!manifest) {
      res.status(404).json({ error: { code: "unknown_bundle", message: `No flagship bundle "${bundleId}".` } });
      return;
    }

    if (parsed.data.unless_removed && !parsed.data.skip_install && (await removedByWorkspace(orgId, bundleId))) {
      res.status(409).json({ error: { code: "bundle_removed", message: `${humaniseBundleId(bundleId)} was removed from this workspace. Install it again to file here.` } });
      return;
    }

    // The list being filed into, before anything is installed: an app that
    // does not make it is not installed for it.
    const wanted = parsed.data.instance ?? null;
    const asked = wanted ? flagshipBundleTargetFor(bundleId, wanted) : null;
    if (wanted && !asked && flagshipBundleTargets(bundleId).length > 0) {
      res.status(409).json({ error: { code: "list_not_in_app", message: `${humaniseBundleId(bundleId)} no longer makes that list. Pick another list.` } });
      return;
    }

    // What the install actually did, reported back so the caller can say so.
    // A bundle that SKINS a module's default table creates no table and no nav
    // entry, so a complete, correct install could leave the screen looking
    // exactly as it did before and the only honest way to answer "did that
    // work?" was to go hunting (2026-08-22).
    let applied: Awaited<ReturnType<typeof applyValidatedBundle>>["applied"] | null = null;

    // Install (autoEnable: enable the bundle's required modules in one step).
    // Unless the caller already installed it via the feature-picker modal — then
    // just commit the captures onto the tables that install created.
    if (!parsed.data.skip_install) {
      const v = await validateBundle(orgId, manifest, { autoEnable: true });
      if (!v.valid) {
        res.status(400).json({ error: { code: "invalid_bundle", message: cannotSetUp(bundleId, v.errors), details: { errors: v.errors } } });
        return;
      }
      // One install of a bundle per workspace at a time, across api
      // processes: two doors filing rows for the same absent app at once
      // otherwise ran the install twice concurrently.
      let result: Awaited<ReturnType<typeof applyValidatedBundle>> | { invalid: unknown };
      try {
        result = await runSerialised(`bundle-install:${orgId}:${bundleId}`, async () => {
          // Validated again under the lock: the holder before us may have just
          // installed it, and the second apply must see that.
          const fresh = await validateBundle(orgId, manifest, { autoEnable: true });
          if (!fresh.valid) return { invalid: fresh.errors } as const;
          return applyValidatedBundle(
            orgId,
            { id: req.session!.id, display_name: req.session!.display_name ?? null, auth_method: req.session!.auth_method, api_token_id: req.session!.api_token_id ?? null },
            fresh,
          );
        });
      } catch (err) {
        // lock_not_available: another install of this app in this workspace
        // held the lock past the wait. Say so, rather than a bare 500.
        if ((err as { code?: string }).code === "55P03") {
          res.status(409).json({ error: { code: "install_in_progress", message: `Another install of ${humaniseBundleId(bundleId)} is still running. Try again in a moment.` } });
          return;
        }
        throw err;
      }
      if ("invalid" in result) {
        res.status(400).json({ error: { code: "invalid_bundle", message: cannotSetUp(bundleId, result.invalid as Array<{ code?: string; message: string }>), details: { errors: result.invalid } } });
        return;
      }
      applied = result.applied;
    }

    const targets = flagshipBundleTargets(bundleId);
    if (targets.length === 0) {
      // Bundle installed but isn't a trackable capture target — nothing to commit.
      res.status(201).json({
        created: 0, module: null, instance: null, route: null,
        ...(applied ? { installed: bundleInstallSummary(manifest, applied) } : {}),
      });
      return;
    }
    // An install can leave the asked list out (the app is on with that part
    // switched off, or the list was deleted since). Say so rather than name a
    // list that is not there.
    if (asked?.instance && !(await getInstance(orgId, asked.instance))) {
      res.status(409).json({ error: { code: "list_not_made", message: `${humaniseBundleId(bundleId)} is on, but its ${asked.label} list is not. Turn that part on under Bundles, or pick another list.` } });
      return;
    }
    const pickTarget = (kind?: string) =>
      targets.find((t) => t.menu_kind === kind) ?? targets[0]!;

    // Commit each fitting pending capture onto its now-real table.
    const onlyIds = parsed.data.item_ids ? new Set(parsed.data.item_ids) : null;
    const pending = await fetchPendingInbox(baseUrl, slug, token);
    let created = 0;
    const errors: Array<{ id: string; status: number; message?: string }> = [];
    // Which captures fit this bundle. The inbox serves each row with its
    // offers judged against the workspace NOW (core-scan's resolve-offers):
    // once the install above has run, a capture that was offered this bundle
    // comes back routed to the table the install made, no bundle id on it. So
    // "fits" is either: still carries the offer (the read could not see the
    // table yet), or is routed to one of the bundle's own tables.
    const fits = (top: { bundle_external_id?: string | null; module?: string; instance?: string | null } | undefined): boolean => {
      if (!top) return false;
      if (top.bundle_external_id && currentBundleId(top.bundle_external_id) === bundleId) return true;
      if (top.bundle_external_id) return false;
      return targets.some((t) => t.module === top.module && (t.instance ?? null) === (top.instance ?? null));
    };
    for (const it of pending) {
      if (onlyIds && !onlyIds.has(it.id)) continue;
      const top = (it.suggested_candidates ?? [])[0];
      // The row's one destination (#3618). Ids handed in ARE the decided set:
      // the queue that offered "Create X & file all N" grouped them by this
      // same destination, so re-judging them by the raw route filed fewer
      // than the button said.
      const dest = it.resolved_destination ?? top ?? undefined;
      if (!onlyIds && !fits(dest ?? undefined)) continue;
      const target = pickTarget(dest?.kind ?? top?.kind ?? undefined);
      const confirmRes = await apiFetch(`${baseUrl}/api/v1/orgs/${slug}/modules/core-scan/inbox/${it.id}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_module: target.module,
          target_kind: target.base_kind.split(":")[1],
          ...(target.instance ? { instance: target.instance } : {}),
          ...(top?.name ? { name: top.name } : {}),
          ...(typeof top?.quantity === "number" ? { quantity: top.quantity } : {}),
        }),
      });
      if (confirmRes.ok) created += 1;
      // The item's own refusal, in its words (#9413).
      else errors.push({ id: it.id, status: confirmRes.status, message: (await refusalOf(confirmRes, "It could not be added.")).message });
    }

    const primary = asked ?? targets[0]!;
    const route = primary.instance ? `/instances/${primary.instance}/items` : `/${primary.module}`;
    res.status(201).json({
      created,
      module: primary.module,
      instance: primary.instance,
      label: primary.label,
      route,
      ...(applied ? { installed: bundleInstallSummary(manifest, applied) } : {}),
      ...(errors.length ? { errors } : {}),
    });
  } catch (err) {
    next(err);
  }
});
