import { clearPart, partStates, setPart } from "../platform/module-parts.js";
import { replayAccountWrite } from "../platform/request-replays.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { activityPresentation } from "@cobblr/platform-contract/activity-summary";
import { nameActivityRows } from "../platform/activity-subjects.js";
import { currencyFromLocale, isCurrency } from "@cobblr/platform-contract/money";
import { getHistoryWriterFor } from "../platform/history-store.js";
// /api/v1/orgs/* — org-scoped routes. Composes requireAuth +
// withTenant on every endpoint so handlers can rely on req.tenant.
//
// Milestone 3 ships just /local, which queries the tenant's
// platform_local table — proves end-to-end that:
//   1. The tenant DB exists
//   2. The tenant user can connect to it
//   3. The base-tenant migrations ran
//   4. The auth + routing middleware correctly swaps Kysely instances
//   5. Two different orgs see two different `platform_local`
//      contents (different `created_at` values)

import { MANAGED_APP_REFRESHERS, roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { Router } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { meta } from "../db/meta.js";
import { getManagedApp } from "../platform/managed-apps.js";
import { handedOverId, isSandboxUser, sandboxEnabled } from "../platform/try-sandbox.js";
import { hardDeleteOrg } from "../platform/delete-org.js";
import { deletionGraceDays } from "../platform/reap-deletions.js";
import { convertDemoToKeep } from "../platform/provision-demo.js";
import { requireAuth } from "../auth/middleware.js";
import { requireRole } from "../auth/capability.js";
import { withTenant } from "../middleware/tenant.js";
import * as activity from "../platform/activity.js";
import { withoutOtherEmails, accountEmailFor, diffWithoutEmails, seesAccountEmails } from "../platform/account-emails.js";
import * as notifications from "../platform/notifications.js";
import { provisionOrgForUser } from "./auth.js";
import { applyBlueprint, BlueprintManifest } from "./blueprint.js";
import { provisionAppWorkspace, ProvisionAppError, refreshManagedApp, importFromOwnApp, pointScanFallbackAtApp } from "../platform/provision-app.js";
import { checkEntitlement } from "../platform/hosted-seams.js";
import { disableModuleForOrg, enableModuleForOrg, isDefaultModule, ModuleCannotDisableError, ModuleRetiredError } from "../modules/enable.js";
import { USER_SOURCE } from "../platform/bundle-claims.js";
import { baseKindOf } from "../platform/entities.js";
import { historyBag } from "../platform/record-history.js";
import { readableHistory } from "../platform/readable-history.js";
import { restoreHistoryVersion, HistoryRestoreError } from "../platform/history-restore.js";
import { describeChanges } from "../platform/history-describe.js";
import { getEntry as getModuleEntry } from "../modules/registry.js";
import { encodeKeysetCursor } from "@cobblr/platform-contract/keyset-cursor";
import { markRequestReadOnly } from "../lib/request-context.js";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";

export const orgsRouter = Router();

orgsRouter.get("/:slug/currency", requireAuth, withTenant, async (req, res, next) => {
  try {
    const row = await meta.selectFrom("orgs").select("main_currency").where("id", "=", req.tenant!.org.id).executeTakeFirstOrThrow();
    res.json({ currency: row.main_currency });
  } catch (err) { next(err); }
});
// AI-REACH: exempt - the workspace accounting preference is chosen by an owner or admin in General settings.
orgsRouter.put("/:slug/currency", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = z.object({ currency: z.string().refine(isCurrency, "Choose an ISO currency") }).safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: { code: "bad_body", message: "Choose an ISO currency" } }); return; }
    await meta.updateTable("orgs").set({ main_currency: parsed.data.currency }).where("id", "=", req.tenant!.org.id).execute();
    res.json(parsed.data);
  } catch (err) { next(err); }
});

// ──────────────────────── a workspace left half made ─────────────────

/** How long a workspace may be mid-provisioning before a person may finish it
 *  themselves: signup holds its answer until the database is made, so one this
 *  young is still being made by the request that created it. */
export const FINISH_SETUP_AFTER_MS = 2 * 60_000;

// POST /orgs/:slug/finish-setup — finish a workspace whose database was never
// made (#5146). Not behind withTenant: that answers 503 tenant_unprovisioned to
// everything here, which is the state this door exists to leave. Any member
// (never a guest) may press it; it is idempotent, and a workspace already whole answers so.
// AI-REACH: exempt - a workspace with no database answers 503 to every assistant call; finishing it is the person's own button on the screen that says it is not set up yet.
// REPLAY: finishes a workspace's database; a workspace already whole answers so
orgsRouter.post("/:slug/finish-setup", requireAuth, async (req, res, next) => {
  try {
    const org = await meta
      .selectFrom("org_memberships as m")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .select(["o.id as id", "o.created_at as created_at", "o.db_credentials_encrypted as credentials", "m.role as role"])
      .where("o.slug", "=", req.params.slug!)
      .where("m.user_id", "=", req.session!.id)
      .executeTakeFirst();
    if (!org) {
      res.status(404).json({ error: { code: "not_found", message: "No workspace by that name is yours." } });
      return;
    }
    // A guest reads what the workspace shares and changes nothing; setting it up is a member's.
    if (!roleSatisfies(org.role, ["member"])) {
      res.status(403).json({ error: { code: "forbidden", message: "A member of this workspace finishes setting it up." } });
      return;
    }
    if (org.credentials) {
      res.json({ finished: true, already: true });
      return;
    }
    if (Date.now() - new Date(org.created_at).getTime() < FINISH_SETUP_AFTER_MS) {
      res.status(409).json({ error: { code: "still_being_made", message: "This workspace is still being set up. Try again in a minute." } });
      return;
    }
    const { finishProvisioning } = await import("../platform/provision-workspace.js");
    try {
      await finishProvisioning(org.id, req.session!.id, { resetFirst: true });
    } catch (err) {
      console.error(`[finish-setup] ${org.id} failed:`, (err as Error).message);
      res.status(503).json({ error: { code: "setup_failed", message: "Setting this workspace up did not finish this time. Nothing was lost; try again in a few minutes." } });
      return;
    }
    res.json({ finished: true, already: false });
  } catch (err) {
    next(err);
  }
});

// ──────────────────────── multi-org listing + create ────────────────

// GET /orgs — list all orgs the current user belongs to. Lets the
// web shell render the workspace switcher without re-using the
// signup/login response (which is cached and goes stale once you
// create a new org mid-session).
orgsRouter.get("/", requireAuth, async (req, res, next) => {
  try {
    const orgs = await meta
      .selectFrom("org_memberships as m")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .select((eb) => ["o.id", "o.name", "o.slug", "o.app_mode", "o.focused", "o.trial_expires_at", "o.viewer_personal", "m.role", eb.selectFrom("org_memberships as om").innerJoin("users as ou", "ou.id", "om.user_id").select("ou.display_name").whereRef("om.org_id", "=", "o.id").where("om.role", "=", "owner").limit(1).as("owner_name")])
      .where("m.user_id", "=", req.session!.id)
      // A workspace whose delete has begun is not offered to switch to (#9071).
      .where("o.dropping_at", "is", null)
      // A token held to one workspace sees that one: the others are not its business.
      .$if(!!req.session!.token_org_id, (qb) => qb.where("o.id", "=", req.session!.token_org_id!))
      .orderBy("o.created_at")
      .execute();
    res.json({ items: orgs.map(({ viewer_personal, ...row }) => ({ ...row, owner_name: row.role === "viewer" && !viewer_personal ? null : row.owner_name })) });
  } catch (err) {
    next(err);
  }
});

const CreateOrgBody = z.object({
  name: readableNameField(120),
  // Optional managed-app id ("yarn"). When set, the new workspace is provisioned
  // AS that app (flagship bundle + app mode), exactly like POST /provision-app
  // and the /auth/signup app branch — so all three create-paths agree. Without
  // it, a plain workspace (the default). `manifest` is the usual test/operator
  // override; production resolves the bundle from the registry server-side.
  app: z.string().min(1).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  manifest: z.unknown().optional(),
  /** Optional workspace blueprint (routes/blueprint.ts manifest) applied
   *  right after provisioning — "a friend sent me their setup; make me a new
   *  workspace from it". Mutually exclusive with `app`. */
  blueprint: z.unknown().optional(),
});

// POST /orgs — create a new workspace for the current user. The user
// becomes owner of the new org. Returns the new {id, name, slug,
// role} so the client can flip the active-org locally.
// GET /orgs/:slug/modules — every registered module + whether it's
// enabled for THIS org. The UI uses this for the "modules" admin
// page (turn things on/off).
orgsRouter.get("/:slug/modules", requireAuth, withTenant, async (req, res, next) => {
  try {
    const registered = (await import("../modules/registry.js")).list();
    const enabled = await meta
      .selectFrom("org_modules")
      .select(["module_name", "version", "enabled_at"])
      .where("org_id", "=", req.tenant!.org.id)
      .execute();
    const enabledSet = new Map(enabled.map((e) => [e.module_name, e]));
    // Each enabled module's parts, on or off here (module-parts.ts): an off
    // part's panels are not sent, and the list says which parts are on, which
    // is how Cobb's tool list and the web's panels both hide an off part.
    const parts = await partStates(req.tenant!.org.id, new Set(enabledSet.keys()));
    const items = registered.filter(m => !m.retirement || enabledSet.has(m.name)).map((m) => {
      const on = enabledSet.get(m.name);
      const mine = parts.filter((p) => p.module === m.name);
      const offParts = new Set(mine.filter((p) => !p.on).map((p) => p.id));
      return {
        name: m.name,
        aliases: m.aliases ?? [],
        retirement: m.retirement ?? null,
        version: m.version,
        displayName: m.displayName,
        description: m.description,
        integration: m.integration ?? null,
        icon: m.icon ?? null,
        // Module layer (foundational/stock/marketplace/user) — the empty
        // dashboard suggests only `stock` first-party domains.
        band: m.band,
        // A user-facing nav entry the module declares despite the core-*/
        // foundational rule that otherwise hides it from the navbar — a page
        // you BROWSE (locations, files, tags, views). Without this the nav had
        // two hardcoded exceptions and everything else landed in
        // /configuration. See docs/design-decisions/configuration-revamp.md.
        nav: m.nav ?? null,
        // Release maturity — the UI shows an Experimental/Beta badge.
        maturity: m.maturity,
        // "multi" → the module can host several named instances (the "+ New
        // thing" funnel offers it). Surfaced from the manifest so the funnel
        // stops hardcoding the set. (Audit 2026-06-26 follow-up.)
        instanceability: m.instanceability,
        // Non-empty → an operator/capability (acts ON these modules'
        // things), not a trackable kind; the funnel's col 1 excludes it.
        operates_on: m.operatesOn,
        // Which side of a grown sidebar the row sits on, when the module
        // says (the web derives it otherwise).
        nav_kind: m.navKind ?? null,
        // Icon-only quick-action for the navbar's right cluster (only
        // surfaced when the module is enabled — the web filters on that).
        headerAction: m.headerAction ?? null,
        dependencies: m.dependencies.map(name => getModuleEntry(name)?.manifest.name ?? name),
        contributes: {
          fieldDefs: m.contributes.fieldDefs.length,
          wires: m.contributes.wires.length,
        },
        // Full panel contributions (not just a count) — the web's panel
        // registry renders these into the target module's pages. Gated at
        // manifest validation: target module must be in operatesOn.
        panels: m.contributes.panels.filter((p) => !p.part || (on && !offParts.has(p.part))),
        parts: m.parts.map((p) => ({ id: p.id, label: p.label, description: p.description, default: p.default, on: mine.find((x) => x.id === p.id)?.on ?? false, chosen: mine.find((x) => x.id === p.id)?.chosen ?? false })),
        // Every workspace gets it at signup, with no decision asked (the
        // kernel's own isDefaultModule). Tests read it so they never switch
        // on by hand what a real signup should have given them.
        born_with: isDefaultModule({ manifest: m }),
        enabled: !!on,
        enabled_version: on?.version ?? null,
        enabled_at: on?.enabled_at ?? null,
      };
    });
    res.json({ items, kept_out_by_server: (await import("../modules/registry.js")).listKeptOut() });
  } catch (err) {
    next(err);
  }
});

// POST /orgs/:slug/module-parts/:moduleName/:part { enabled: true | false | null }
// — turn one part of a module on or off for the workspace, or (null) let it
// follow its default again. Hides, never deletes (module-parts.ts).
// AI-ACTION: platform:set-module-part
orgsRouter.post("/:slug/module-parts/:moduleName/:part", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:set-module-part"))) return;
    const name = getModuleEntry(req.params.moduleName ?? "")?.manifest.name;
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (!name || !(enabled === true || enabled === false || enabled === null)) {
      res.status(400).json({ error: { code: "invalid_body", message: "Name a module and say enabled true, false or null." } });
      return;
    }
    const orgId = req.tenant!.org.id;
    if (!(await partStates(orgId)).some((p) => p.module === name && p.id === req.params.part)) {
      res.status(404).json({ error: { code: "not_found", message: "That module is off here or has no such part." } });
      return;
    }
    if (enabled === null) await clearPart(orgId, name, req.params.part!);
    else await setPart(orgId, name, req.params.part!, enabled, req.session!.id);
    res.json({ part: (await partStates(orgId)).find((p) => p.module === name && p.id === req.params.part) });
  } catch (err) {
    next(err);
  }
});

// POST /orgs/:slug/modules/:moduleName/enable — enable a module for
// the workspace post-signup. Idempotent: returns already_enabled=true
// instead of erroring if the module's already on.
// AI-ACTION: platform:enable-module
orgsRouter.post(
  "/:slug/modules/:moduleName/enable",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      // Turning a module on is builder work: the admin tier, by rank.
      if (!(await requireCapability(req, res, "platform:enable-module"))) return;
      const name = req.params.moduleName;
      if (!name) {
        res.status(400).json({ error: { code: "missing_id", message: "module name required" } });
        return;
      }
      if (!getModuleEntry(name)) {
        res.status(404).json({
          error: { code: "not_found", message: `module not registered: ${name}` },
        });
        return;
      }
      // Pinned with a 'user' claim so a later bundle uninstall never
      // auto-disables a module the user turned on themselves.
      const result = await enableModuleForOrg(req.tenant!.org.id, name, {
        userId: req.session!.id,
        claimedBy: USER_SOURCE,
      });
      res.status(result.alreadyEnabled ? 200 : 201).json({
        module: getModuleEntry(name)!.manifest.name,
        already_enabled: result.alreadyEnabled,
        migrations_applied: result.migrationsApplied,
        last_migration: result.lastMigration,
      });
    } catch (err) {
      if (err instanceof ModuleRetiredError) {
        res.status(409).json({ error: { code: "module_retired", message: err.message } });
        return;
      }
      next(err);
    }
  },
);

// POST /orgs/:slug/modules/:moduleName/disable — clean up the
// module's Pillar-E contributions (field-defs + wires it owns) and
// drop the org_modules row. Tenant tables are NOT dropped (data
// preservation); re-enabling the module later re-runs migrations
// against existing tables, which is a no-op.
// AI-ACTION: platform:disable-module
orgsRouter.post(
  "/:slug/modules/:moduleName/disable",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!(await requireCapability(req, res, "platform:disable-module"))) return;
      const name = req.params.moduleName;
      if (!name) {
        res.status(400).json({ error: { code: "missing_id", message: "module name required" } });
        return;
      }
      await disableModuleForOrg(req.tenant!.org.id, name);
      res.status(204).end();
    } catch (err) {
      // Surface dependent-module errors as 400 (user-actionable)
      // rather than 500.
      if (err instanceof ModuleCannotDisableError) {
        res.status(400).json({ error: { code: "module_in_use", message: err.message } });
        return;
      }
      next(err);
    }
  },
);

// DELETE /orgs/:slug — owner-only. Drops the tenant DB, removes
// the meta-side artifacts (memberships, invites, bundles, wires,
// field-defs, activity_log for this org), then the org row itself.
// Hard delete. Phase-0 minimum-viable; later versions might support
// "archive" instead.
// AI-REACH: deleting the whole workspace, every record in it, and its database.
// The one thing in here that no undo reaches, so it stays a person's own click.
// UI-REACH: legacy immediate teardown for API clients; Settings requests deletion with a backup and grace period instead.
orgsRouter.delete("/:slug", requireAuth, withTenant, async (req, res, next) => {
  try {
    // A support session's write mode is for fixing a record. Deleting the workspace
    // would also delete the log of who did it, so it goes through the console's own door.
    if (req.impersonation) {
      res.status(403).json({ error: { code: "impersonation_cannot_delete", message: "A support session can't delete a workspace." } });
      return;
    }
    if (req.tenant!.role !== "owner") {
      res.status(403).json({
        error: { code: "forbidden", message: "Only the workspace owner can delete it." },
      });
      return;
    }
    // Shared with the operator console's delete (platform/delete-org.ts).
    await hardDeleteOrg(req.tenant!.org.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// POST /orgs/:slug/deletion: owner only. Ask for this workspace to be deleted
// after the grace period (CLAUDE.md section 7: a backup, a grace period, then
// the database is dropped by platform/reap-deletions.ts). The owner types the
// workspace's name, the way every destructive setting asks. Until the day the
// workspace works as before and every member sees the date.
// AI-REACH: deleting a workspace is the owner's decision alone, made on the page.
const DeletionBody = z.object({ confirm_name: z.string().max(200) });
orgsRouter.post("/:slug/deletion", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (req.impersonation) {
      res.status(403).json({ error: { code: "impersonation_cannot_delete", message: "A support session can't delete a workspace." } });
      return;
    }
    if (req.tenant!.role !== "owner") {
      res.status(403).json({ error: { code: "forbidden", message: "Only an owner can delete this workspace." } });
      return;
    }
    const parsed = DeletionBody.safeParse(req.body);
    const typed = parsed.success ? parsed.data.confirm_name.trim().toLowerCase() : "";
    if (typed !== req.tenant!.org.name.trim().toLowerCase()) {
      res.status(400).json({
        error: { code: "name_mismatch", message: `Type the workspace's name, ${req.tenant!.org.name}, to delete it.` },
      });
      return;
    }
    const now = new Date();
    const due = new Date(now.getTime() + deletionGraceDays() * 86_400_000);
    await meta
      .updateTable("orgs")
      .set({ deletion_requested_at: now, deletion_requested_by: req.session!.id, deletion_due_at: due, updated_at: now })
      .where("id", "=", req.tenant!.org.id)
      .execute();
    await activity.log({
      orgId: req.tenant!.org.id,
      userId: req.session!.id,
      action: "workspace_deletion_scheduled",
      ref: { module: null, entityType: "org", entityId: req.tenant!.org.id },
      diff: { deletion_due_at: due.toISOString() },
    });
    res.status(202).json({ deletion_due_at: due.toISOString() });
  } catch (err) {
    next(err);
  }
});

// DELETE /orgs/:slug/deletion: owner only. Keep the workspace: clears the request.
// AI-REACH: the other half of the owner's deletion decision; on the page with it.
orgsRouter.delete("/:slug/deletion", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (req.tenant!.role !== "owner") {
      res.status(403).json({ error: { code: "forbidden", message: "Only an owner can keep this workspace." } });
      return;
    }
    await meta
      .updateTable("orgs")
      .set({ deletion_requested_at: null, deletion_requested_by: null, deletion_due_at: null, updated_at: new Date() })
      .where("id", "=", req.tenant!.org.id)
      .execute();
    await activity.log({
      orgId: req.tenant!.org.id,
      userId: req.session!.id,
      action: "workspace_deletion_cancelled",
      ref: { module: null, entityType: "org", entityId: req.tenant!.org.id },
    });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// GET /orgs/:slug/trial — what kind of workspace this is, for the strip at the
// foot of the page that says so. Three answers:
//   sandbox  the no-account hour; expires_at is when it is deleted
//   trial    an account trial; expires_at is when it ends, email is the way in
//   none     a kept, paid or self-hosted workspace; nothing to say
// The web used to work this out from a localStorage key the landing page wrote,
// which meant a kept workspace had no state at all (the key was cleared and
// nothing replaced it), and an ordinary trial never had one. Asking the server
// makes every browser agree with the reaper.
orgsRouter.get("/:slug/trial", requireAuth, withTenant, async (req, res, next) => {
  try {
    const org = await meta
      .selectFrom("orgs")
      .select(["sandbox", "trial_expires_at", "deletion_due_at"])
      .where("id", "=", req.tenant!.org.id)
      .executeTakeFirstOrThrow();
    const user = await meta
      .selectFrom("users")
      .select("email")
      .where("id", "=", req.session!.id)
      .executeTakeFirstOrThrow();
    const kind = org.sandbox ? "sandbox" : org.trial_expires_at ? "trial" : "none";
    // A kept sandbox whose owner has not yet come in through a real door: the
    // anonymous link (and the emailed one) are still the only ways back, so
    // the strip offers Resend and Set a password. Once a password is chosen or
    // the emailed link is used, the sandbox links are revoked and this is
    // false, and an ordinary trial (signup with a password) never had one.
    const open =
      kind === "trial"
        ? await meta
            .selectFrom("try_sandbox_tokens")
            .select("id")
            .where("org_id", "=", req.tenant!.org.id)
            .where("user_id", "=", req.session!.id)
            .where("revoked_at", "is", null)
            .where("expires_at", ">", new Date())
            .executeTakeFirst()
        : undefined;
    res.json({
      kind,
      expires_at: kind === "none" ? null : org.trial_expires_at?.toISOString() ?? null,
      // A sandbox user's address is a placeholder nobody can read mail at.
      email: kind === "trial" ? user.email : null,
      link_open: !!open,
      // An owner asked for this workspace to be deleted: the day it goes, for
      // every member, whatever the kind above.
      deletion_due_at: org.deletion_due_at?.toISOString() ?? null,
    });
  } catch (err) {
    next(err);
  }
});

// POST /orgs/:slug/convert-to-keep — owner-only. Turn a trial/demo workspace into a kept
// one: clear its expiry + per-demo unlocks and move it to a paid plan, so the reaper never
// touches it and the trial caps no longer apply. The conversion funnel at a demo's expiry.
// AI-REACH: moving a trial onto a paid plan. Money, and the owner's alone.
orgsRouter.post("/:slug/convert-to-keep", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (req.tenant!.role !== "owner") {
      res.status(403).json({ error: { code: "forbidden", message: "Only the workspace owner can keep it." } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const row = await meta.selectFrom("orgs").select("trial_expires_at").where("id", "=", orgId).executeTakeFirst();
    if (!row || row.trial_expires_at == null) {
      res.status(409).json({ error: { code: "not_a_trial", message: "This workspace isn't a trial or demo." } });
      return;
    }
    // Keeping a trial/demo moves it to a PAID plan — gate through the entitlement seam so it
    // can't be a free self-serve escape from the trial cap. The trial guard denies
    // `plan.upgrade` (unless this specific demo was unlocked for it); the cloud billing
    // overlay registers a guard that allows it after checkout. No guard (self-host) → allowed,
    // but self-host has no trial_expires_at so it already 409'd above.
    const ent = await checkEntitlement({ orgId, feature: "plan.upgrade", userId: req.session?.id });
    if (!ent.allow) {
      res.status(402).json({ error: { code: "upgrade_required", message: ent.reason ?? "Keeping this workspace requires checkout." } });
      return;
    }
    await convertDemoToKeep(orgId);
    res.json({ ok: true, plan: "paid" });
  } catch (err) {
    next(err);
  }
});

// PATCH /orgs/:slug/app-mode — owner-only. Flip a workspace into a managed
// vertical app ("Cobblr for Yarn") — the web then hides ALL platform chrome and
// lands the user in the app — or clear it back to a normal platform workspace.
// Body: { app: "yarn" } to set (home_path + label come from the server-side
// managed-app registry), or { app: null } to clear. Setting app_mode does NOT
// itself install the app's bundle — that's done separately (the workspace is
// expected to already have, or get, the flagship bundle applied); this only
// records "treat this workspace as that managed app + lock it down."
const AppModeBody = z.object({ app: z.string().min(1).nullable() });
// AI-REACH: locking a workspace into ONE app, which is what its owner sees
// instead of Cobblr from then on. A decision about the product someone is
// using, taken deliberately on a screen that explains it.
orgsRouter.patch("/:slug/app-mode", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (req.tenant!.role !== "owner") {
      res.status(403).json({
        error: { code: "forbidden", message: "Only the workspace owner can change app mode." },
      });
      return;
    }
    const parsed = AppModeBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    let appMode: { app: string; home_path: string; label: string } | null = null;
    if (parsed.data.app) {
      const app = getManagedApp(parsed.data.app);
      if (!app) {
        res.status(400).json({ error: { code: "unknown_app", message: `Unknown managed app "${parsed.data.app}".` } });
        return;
      }
      appMode = { app: app.id, home_path: app.homePath, label: app.label };
      await pointScanFallbackAtApp(req.tenant!.org.id, app);
    }
    await meta
      .updateTable("orgs")
      .set({
        app_mode: (appMode ? sql`${JSON.stringify(appMode)}::jsonb` : null) as never,
        updated_at: new Date(),
      })
      .where("id", "=", req.tenant!.org.id)
      .execute();
    await activity.log({
      orgId: req.tenant!.org.id,
      userId: req.session!.id,
      action: appMode ? "app_mode_set" : "app_mode_cleared",
      ref: { module: null, entityType: "org", entityId: req.tenant!.org.id },
      diff: { app_mode: appMode },
    });
    res.json({ app_mode: appMode });
  } catch (err) {
    next(err);
  }
});

// PATCH /orgs/:slug/focused — owner/admin. Flip "focused mode" on this workspace:
// the web shell hides the builder chrome (marketplace / add-modules / AI builder /
// Configuration / the "+ New thing" funnel) so a non-technical owner sees a
// finished app, not a toolkit. SOFTER than app_mode — the workspace stays fully
// navigable and any owner/admin can flip it straight back ("Explore the full
// platform"). Body: { focused: boolean }.
const FocusedBody = z.object({ focused: z.boolean() });
// AI-ACTION: platform:set-simple-mode
orgsRouter.patch("/:slug/focused", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:set-simple-mode"))) return;
    const parsed = FocusedBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    await meta
      .updateTable("orgs")
      .set({ focused: parsed.data.focused, updated_at: new Date() })
      .where("id", "=", req.tenant!.org.id)
      .execute();
    await activity.log({
      orgId: req.tenant!.org.id,
      userId: req.session!.id,
      action: parsed.data.focused ? "focused_enabled" : "focused_disabled",
      ref: { module: null, entityType: "org", entityId: req.tenant!.org.id },
      diff: { focused: parsed.data.focused },
    });
    res.json({ focused: parsed.data.focused });
  } catch (err) {
    next(err);
  }
});

// PATCH /orgs/:slug — owner-only workspace rename. Two independent edits:
//   • name  — the display name (safe; URLs/bookmarks/API paths are unaffected).
//   • slug  — the URL handle (RISKY: every existing /w/<old-slug>/ link and any
//             API token path keyed on the old slug breaks). The web gates this
//             behind an explicit "advanced" opt-in. The slug stays the immutable
//             identity unless deliberately changed here; it's normalised + checked
//             for uniqueness against every other workspace.
const normalizeSlug = (s: string) =>
  s.toLowerCase().replace(/['’]s\b/g, "").replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const RenameBody = z
  .object({ name: readableNameField(120).optional(), slug: z.string().trim().min(1).max(60).optional() })
  .refine((b) => b.name !== undefined || b.slug !== undefined, { message: "Provide a name and/or slug." });
// AI-ACTION: platform:rename-workspace
orgsRouter.patch("/:slug", requireAuth, withTenant, async (req, res, next) => {
  try {
    // The action's declaration first (the same door Cobb's rename reads, #5170),
    // then its owner floor, which platform:rename-workspace's min_role holds too.
    if (!(await requireCapability(req, res, "platform:rename-workspace"))) return;
    if (req.tenant!.role !== "owner") {
      res.status(403).json({ error: { code: "forbidden", message: "Only the workspace owner can rename it." } });
      return;
    }
    const parsed = RenameBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const current = await meta.selectFrom("orgs").select(["name", "slug"]).where("id", "=", orgId).executeTakeFirstOrThrow();
    const update: { name?: string; slug?: string; updated_at: Date } = { updated_at: new Date() };
    if (parsed.data.name !== undefined) update.name = parsed.data.name.trim();
    let newSlug = current.slug;
    if (parsed.data.slug !== undefined) {
      newSlug = normalizeSlug(parsed.data.slug);
      if (!newSlug) {
        res.status(400).json({ error: { code: "invalid_slug", message: "That URL is empty after cleanup — use letters, numbers, and dashes." } });
        return;
      }
      if (newSlug !== current.slug) {
        const taken = await meta.selectFrom("orgs").select("id").where("slug", "=", newSlug).where("id", "!=", orgId).executeTakeFirst();
        if (taken) {
          res.status(409).json({ error: { code: "slug_taken", message: `The URL "${newSlug}" is already in use — pick another.` } });
          return;
        }
        update.slug = newSlug;
      }
    }
    await meta.updateTable("orgs").set(update as never).where("id", "=", orgId).execute();
    await activity.log({
      orgId,
      userId: req.session!.id,
      action: "org_renamed",
      ref: { module: null, entityType: "org", entityId: orgId },
      diff: { name: { from: current.name, to: update.name ?? current.name }, slug: { from: current.slug, to: newSlug } },
    });
    res.json({ name: update.name ?? current.name, slug: newSlug });
  } catch (err) {
    next(err);
  }
});

// POST /orgs/:slug/refresh-app — re-apply the latest published version of this
// managed app's bundle if it's behind ("auto-update on use"). Owner/admin; safe
// + idempotent (no-op when current). The web calls it once per session when a
// managed-app user enters the app. `manifest` is a test/operator override.
const RefreshAppBody = z.object({ manifest: z.unknown().optional() });
// AI-REACH: the app refreshes itself on entry; there is nothing here for anyone to decide
orgsRouter.post("/:slug/refresh-app", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, ...MANAGED_APP_REFRESHERS)) return;
    const parsed = RefreshAppBody.safeParse(req.body ?? {});
    const result = await refreshManagedApp(req.tenant!.org.id, req.session!.id, parsed.success ? parsed.data.manifest : undefined);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /orgs/:slug/import-app — graduation: copy a managed app's data (source_slug,
// the user's "Cobblr for Yarn") INTO this (full) workspace. Ensures the matching
// instance + fields exist here, then copies the items. Owner/admin of the target;
// the caller must also be a member of the source. Source data is left untouched.
const ImportAppBody = z.object({ source_slug: z.string().min(1) });
// AI-ACTION: platform:import-app
orgsRouter.post("/:slug/import-app", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:import-app"))) return;
    const parsed = ImportAppBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    const r = await importFromOwnApp(req.tenant!.org.id, req.session!.id, parsed.data.source_slug);
    if (!r.ok) {
      res.status(r.status).json({ error: { code: r.code, message: r.message } });
      return;
    }
    res.json({ imported: r.imported, instance: r.instance });
  } catch (err) {
    if (err instanceof ProvisionAppError) {
      res.status(400).json({ error: { code: err.code, message: err.message, details: err.detail } });
      return;
    }
    next(err);
  }
});

// AI-REACH: creating a workspace is account-level and happens before any
// workspace exists to ask in. The assistant lives inside one.
orgsRouter.post("/", requireAuth, replayAccountWrite, async (req, res, next) => {
  try {
    const parsed = CreateOrgBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues },
      });
      return;
    }
    // A sandbox guest cannot make workspaces.
    //
    // Reported from the live box: somebody in an EXPIRED sandbox created a new
    // workspace and kept using it. Two things let that happen. The session
    // outlives the sandbox, and a workspace made this way is not marked
    // `sandbox`, so the reaper - which only ever deletes sandboxes - would never
    // collect it. An anonymous visitor could mint permanent databases on a box
    // that hands out anonymous logins, without limit and without an address to
    // trace them to.
    //
    // The entitlement seam above cannot cover this: it is a no-op in open core,
    // which is exactly where a self-hoster running try boxes lives.
    if (await isSandboxUser(req.session!.id)) {
      res.status(403).json({
        error: {
          code: "sandbox_cannot_create_workspace",
          message: "A sandbox is one workspace. Add your email to keep this one, or make an account.",
        },
      });
      return;
    }
    // Entitlement seam: the hosted overlay gates how many workspaces a user's
    // plan allows (user-scoped, so orgId is empty). No-op in open core.
    const ent = await checkEntitlement({
      orgId: "",
      feature: "workspaces.create",
      userId: req.session!.id,
    });
    if (!ent.allow) {
      res.status(402).json({
        error: { code: "plan_limit", message: ent.reason ?? "Your plan's workspace limit is reached." },
      });
      return;
    }
    // `app` set → provision a managed app (bundle + app mode), same as
    // /provision-app and the signup app branch. Else a plain workspace.
    let orgId: string, slug: string;
    if (parsed.data.app) {
      const result = await provisionAppWorkspace(req.session!.id, parsed.data.app, parsed.data.manifest, {
        display_name: req.session!.display_name ?? null,
        auth_method: req.session!.auth_method,
        api_token_id: req.session!.api_token_id ?? null,
      });
      orgId = result.orgId;
      slug = result.slug;
    } else {
      ({ orgId, slug } = await provisionOrgForUser(req.session!.id, parsed.data.name));
    }
    await meta.updateTable("orgs").set({ main_currency: currencyFromLocale(req.get("Accept-Language")?.split(",")[0]?.split(";")[0]) }).where("id", "=", orgId).execute();
    // Seed the fresh workspace from a blueprint (validated; the caller is the
    // brand-new org's owner, so the same trust as the Settings→Blueprint
    // import applies). A bad manifest fails the request BEFORE anything else
    // sees the workspace — the org exists but is empty, same as a plain create.
    let blueprintApplied: { name: string } | null = null;
    if (parsed.data.blueprint !== undefined && !parsed.data.app) {
      const bp = BlueprintManifest.safeParse(parsed.data.blueprint);
      if (!bp.success) {
        res.status(400).json({
          error: { code: "invalid_blueprint", message: invalidBodyMessage(bp.error.issues), details: bp.error.issues },
        });
        return;
      }
      await applyBlueprint(
        orgId,
        {
          id: req.session!.id,
          display_name: req.session!.display_name ?? null,
          auth_method: req.session!.auth_method,
          api_token_id: req.session!.api_token_id ?? null,
        },
        bp.data,
      );
      blueprintApplied = { name: bp.data.name };
    }
    const row = await meta
      .selectFrom("org_memberships as m")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .select((eb) => ["o.id", "o.name", "o.slug", "o.app_mode", "o.focused", "o.trial_expires_at", "m.role", eb.selectFrom("org_memberships as om").innerJoin("users as ou", "ou.id", "om.user_id").select("ou.display_name").whereRef("om.org_id", "=", "o.id").where("om.role", "=", "owner").limit(1).as("owner_name")])
      .where("m.user_id", "=", req.session!.id)
      .where("o.id", "=", orgId)
      .executeTakeFirstOrThrow();
    res.status(201).json({ org: row, slug, ...(blueprintApplied ? { blueprint_applied: blueprintApplied } : {}) });
  } catch (err) {
    if (err instanceof ProvisionAppError) {
      res.status(400).json({ error: { code: err.code, message: err.message, details: err.detail } });
      return;
    }
    next(err);
  }
});

// POST /orgs/provision-app — one-step managed-app provisioning ("Cobblr for
// Yarn"): create a workspace, apply the app's flagship bundle, and flip it into
// app mode. The web lands the user straight in the locked app. `app` is keyed
// against the server-side managed-app registry; `manifest` is the app's bundle
// (caller-supplied for now — a server-side registry fetch is the follow-up).
const ProvisionAppBody = z.object({ app: z.string().min(1), manifest: z.unknown() });
// AI-REACH: provisioning a new app workspace: account-level, same as creating one.
// UI-REACH: manifest-based provisioning for managed-app clients; people create an app workspace through signup or the workspace picker, which resolve the manifest server-side.
orgsRouter.post("/provision-app", requireAuth, replayAccountWrite, async (req, res, next) => {
  try {
    const parsed = ProvisionAppBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    const ent = await checkEntitlement({ orgId: "", feature: "workspaces.create", userId: req.session!.id });
    if (!ent.allow) {
      res.status(402).json({ error: { code: "plan_limit", message: ent.reason ?? "Your plan's workspace limit is reached." } });
      return;
    }
    const result = await provisionAppWorkspace(req.session!.id, parsed.data.app, parsed.data.manifest, {
      display_name: req.session!.display_name ?? null,
      auth_method: req.session!.auth_method,
      api_token_id: req.session!.api_token_id ?? null,
    });
    await meta.updateTable("orgs").set({ main_currency: currencyFromLocale(req.get("Accept-Language")?.split(",")[0]?.split(";")[0]) }).where("id", "=", result.orgId).execute();
    res.status(201).json({ slug: result.slug, app_mode: result.app });
  } catch (err) {
    if (err instanceof ProvisionAppError) {
      res.status(400).json({ error: { code: err.code, message: err.message, details: err.detail } });
      return;
    }
    next(err);
  }
});

orgsRouter.get("/:slug/local", requireAuth, withTenant, async (req, res, next) => {
  try {
    const rows = await req.tenant!.db
      .selectFrom("platform_local")
      .select(["key", "value", "updated_at"])
      .orderBy("key")
      .execute();
    res.json({
      org: req.tenant!.org,
      role: req.tenant!.role,
      rows,
    });
  } catch (err) {
    next(err);
  }
});

// Queue jobs for this workspace. Read-only; admins use this to see
// what background work is queued, running, done, or failed.
orgsRouter.get("/:slug/queue/jobs", requireAuth, withTenant, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const statusParam = typeof req.query.status === "string" ? req.query.status : null;
    let q = meta
      .selectFrom("core_queue_jobs")
      .select([
        "id",
        "queue",
        "payload",
        "status",
        "attempts",
        "max_attempts",
        "run_at",
        "locked_at",
        "locked_by",
        "completed_at",
        "failed_at",
        "error",
        "created_at",
      ])
      .where("org_id", "=", req.tenant!.org.id)
      .orderBy("created_at", "desc")
      .limit(limit);
    if (statusParam) {
      q = q.where("status", "=", statusParam as never);
    }
    const items = await q.execute();
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

// AI-ACTION: platform:restore-record-version
orgsRouter.post("/:slug/activity/:entryId/restore", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:restore-record-version"))) return;
    const body = z.object({ kind: z.string().min(1), entity_id: z.string().min(1), expected_latest_id: z.number().int().positive() }).safeParse(req.body);
    const entryId = Number(req.params.entryId);
    if (!body.success || !Number.isSafeInteger(entryId) || entryId < 1) {
      res.status(400).json({ error: { code: "bad_body", message: "Choose a history entry and its record." } }); return;
    }
    await restoreHistoryVersion(req.tenant!.org.id, req.session!.id, req.tenant!.role, body.data.kind, body.data.entity_id, entryId, body.data.expected_latest_id);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof HistoryRestoreError) res.status(err.status).json({ error: { code: "history_restore", message: err.message } });
    else next(err);
  }
});

orgsRouter.get("/:slug/activity", requireAuth, withTenant, async (req, res, next) => {
  try {
    // A feed only reads: what each row's record resolves through (its place,
    // its instance, an override) is asked once for the request, not once per row
    // (180 meta statements for 100 rows, main red on run 37212).
    markRequestReadOnly();
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const actionsParam = typeof req.query.actions === "string" ? req.query.actions : null;
    const actions = actionsParam
      ? actionsParam.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const authParam = typeof req.query.auth_methods === "string" ? req.query.auth_methods : null;
    const authMethods = authParam
      ? (authParam
          .split(",")
          .map((s) => s.trim())
          .filter((s): s is "session" | "api_token" | "system" =>
            s === "session" || s === "api_token" || s === "system"))
      : undefined;
    const apiTokenId = typeof req.query.api_token_id === "string" ? req.query.api_token_id : undefined;
    // `kind` is how an app names a kind ("digifab:job", or a bare "job"); it narrows by the module and type the log keeps.
    const kindParam = typeof req.query.kind === "string" ? /^(?:([a-z0-9][a-z0-9_-]*):)?([a-z0-9_-]+)$/.exec(req.query.kind) : null;
    const entityType = typeof req.query.entity_type === "string" ? req.query.entity_type : kindParam?.[2];
    const moduleParam = typeof req.query.module === "string" ? req.query.module : kindParam?.[1];
    const moduleName = moduleParam && /^[a-z0-9][a-z0-9_-]*$/.test(moduleParam) ? moduleParam : undefined;
    // Older than this entry: the log is newest-first by id, so the last id of
    // a page is where the next one starts, and new entries arriving meanwhile
    // cannot shift it.
    const before = Number(req.query.before);
    // One record's history (the History panel on every record): its kind is
    // resolved to the module kind it is logged under, so a collection's item
    // ("vehicles:item") reads the same log as the module's own kind.
    const entityKind = typeof req.query.entity_kind === "string" ? req.query.entity_kind : "";
    const entityId = typeof req.query.entity_id === "string" ? req.query.entity_id : "";
    let entity: { module: string; type: string; id: string } | undefined;
    if (entityKind && entityId) {
      const [module, type] = (await baseKindOf(req.tenant!.org.id, entityKind)).split(":");
      if (module && type) entity = { module, type, id: entityId };
    }
    // entity_type with entity_id and no entity_kind: one thing the kernel logs
    // with no module (a wire's own firings, #6129).
    const ownId = entityType && entityId && !entityKind ? entityId : undefined;
    // Only a box that hands out sandboxes has hand-over rows to look for.
    const fromId = sandboxEnabled() ? await handedOverId(req.tenant!.org.id) : null;
    const filters = { orgId: req.tenant!.org.id, ...(fromId != null ? { fromId } : {}), limit, actions, authMethods, apiTokenId, entityType, ...(moduleName ? { moduleName } : {}), ...(ownId ? { entityId: ownId } : {}), ...(entity ? { entity } : {}) };
    const [items, total] = await Promise.all([
      activity.list({ ...filters, ...(Number.isSafeInteger(before) && before > 0 ? { cursorBeforeId: before } : {}) }),
      activity.count(filters),
    ]);

    // Enrich with token names + user display names so the UI can
    // show "via 'claude-on-mac'" instead of bare UUIDs.
    const tokenIds = [...new Set(items.map((i) => i.api_token_id).filter((x): x is string => !!x))];
    const userIds = [...new Set(items.map((i) => i.user_id).filter((x): x is string => !!x))];
    const tokenRows = tokenIds.length
      ? await meta
          .selectFrom("api_tokens")
          .select(["id", "name", "token_prefix", "user_id"])
          .where("id", "in", tokenIds)
          .execute()
      : [];
    const userRows = userIds.length
      ? await meta
          .selectFrom("users")
          .select(["id", "display_name", "email"])
          .where("id", "in", userIds)
          .execute()
      : [];
    const tokenById = new Map(tokenRows.map((t) => [t.id, t]));
    // A personal API token is its owner's: its name and prefix are shown to
    // them and to an owner or admin. Everyone else reads "an API token".
    const seesTokens = roleSatisfies(req.tenant!.role, ["owner", "admin"]);
    const tokenFor = (id: string) => {
      const t = tokenById.get(id);
      if (t && !seesTokens && t.user_id !== req.session!.id) return { id, name: "an API token", prefix: null };
      return { id, name: t?.name ?? "(revoked)", prefix: t?.token_prefix ?? null };
    };
    const userById = new Map(userRows.map((u) => [u.id, u]));

    // Each row's subject named and linked, by the one namer every door the
    // log is read through shares (activity-subjects.ts, #5906).
    const names = await nameActivityRows(req.tenant!.org, req.tenant!.db, { userId: req.session!.id, role: req.tenant!.role }, items);
    const kindOf = (i: { id: number; module_name: string | null; entity_type: string }): string | undefined => names.get(i.id)?.kind ?? undefined;

    const writersByKind = new Map<string, ReturnType<typeof getHistoryWriterFor>>();
    for (const i of items) {
      const kind = kindOf(i) ?? (i.module_name ? `${i.module_name}:${i.entity_type}` : i.entity_type);
      if (roleSatisfies(req.tenant!.role, ["owner", "admin"]) && Object.keys(historyBag(historyBag(i.diff).version_before)).length && !writersByKind.has(kind)) writersByKind.set(kind, getHistoryWriterFor(req.tenant!.org.id, kind));
    }
    // Each line as this reader may read it (readable-history.ts): no field hidden from them, never the earlier row.
    const readable = await readableHistory(req.tenant!.org.id, { userId: req.session!.id, role: req.tenant!.role },
      items.map((i) => ({ module_name: i.module_name, entity_type: i.entity_type, kind: kindOf(i), diff: seesAccountEmails(req.tenant!.role) || !/^invite_/.test(i.action) ? i.diff : diffWithoutEmails(i.diff) })));
    const shown = await Promise.all(items.map(async (i, n) => {
      const kind = kindOf(i) ?? (i.module_name ? `${i.module_name}:${i.entity_type}` : i.entity_type);
      return { ...i, diff: readable[n], restorable: !!Object.keys(historyBag(historyBag(i.diff).version_before)).length && !!await writersByKind.get(kind) };
    }));

    // What each edit changed, in words: labels, values by type, a photo as a
    // photo, never a column name, an id or a path (history-describe.ts).
    const said = await describeChanges(
      req.tenant!.org.id,
      req.tenant!.org.slug,
      shown.map((i) => {
        const base = i.module_name ? `${i.module_name}:${i.entity_type}` : i.entity_type;
        const coll = kindOf(i) ?? (entityKind || null);
        return { action: i.action, diff: i.diff, kinds: coll && coll !== base ? [coll, base] : [base] };
      }),
      { userId: req.session!.id },
    ).catch((err) => {
      console.error("[activity] describing changes failed:", (err as Error).message);
      return items.map(() => []);
    });

    const answer = {
      items: shown.map((i, n) => {
        const entry = {
        ...i,
        said: said[n] ?? [],
        // Rows about the workspace itself have no record to resolve: a module
        // is said by its name ("turned on Lists"), an account joining by the
        // workspace it joined, never by the internal type ("org module").
        entity_title: names.get(i.id)?.title ?? null,
        entity_kind: names.get(i.id)?.kind ?? null,
        actor: i.user_id
          ? {
              id: i.user_id,
              display_name: userById.get(i.user_id)?.display_name ?? null,
              email: accountEmailFor({ id: req.session!.id, role: req.tenant!.role }, i.user_id, userById.get(i.user_id)?.email ?? null),
            }
          : null,
        token: i.api_token_id ? tokenFor(i.api_token_id) : null,
        };
        const presentation = activityPresentation({ ...entry, diff: { ...historyBag(entry.diff), ...names.get(i.id)?.contextDiff } }, req.tenant!.org.slug, req.session!.id, names.get(i.id)?.subject);
        return { ...entry, ...presentation };
      }),
      total,
      // The next page starts below the last id shown; null once this page is short.
      next_before: items.length === limit ? items[items.length - 1]!.id : null,
    };
    // A row's words, diff and subject come from many places that may name an account; whoever
    // may not read other accounts' addresses reads none of them here (#8659).
    if (seesAccountEmails(req.tenant!.role)) return void res.json(answer);
    const orgId = req.tenant!.org.id;
    const accounts = await meta.selectFrom("org_memberships as m").innerJoin("users as u", "u.id", "m.user_id").select(["u.id", "u.email"]).where("m.org_id", "=", orgId).execute();
    const invited = await meta.selectFrom("workspace_invites").select("invited_email").where("org_id", "=", orgId).where("invited_email", "is not", null).execute();
    res.json(withoutOtherEmails(answer, [...accounts.filter((a) => a.id !== req.session!.id).map((a) => a.email), ...invited.map((i) => i.invited_email!)]));
  } catch (err) {
    next(err);
  }
});

orgsRouter.get("/:slug/notifications", requireAuth, withTenant, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const unreadOnly = req.query.unread === "1";
    const before = typeof req.query.before === "string" ? req.query.before : undefined;
    const items = await notifications.listForUser(req.session!.id, req.tenant!.org.id, {
      limit,
      unreadOnly,
      ...(before ? { before } : {}),
    });
    // Where the next page starts: the last row's time and id, so a
    // notification arriving meanwhile cannot shift it.
    const last = items[items.length - 1];
    res.json({
      items,
      next_before: items.length === limit && last ? encodeKeysetCursor(last.created_at, last.id) : null,
    });
  } catch (err) {
    next(err);
  }
});

orgsRouter.get(
  "/:slug/notifications/unread-count",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const count = await notifications.unreadCount(
        req.session!.id,
        req.tenant!.org.id,
      );
      res.json({ count });
    } catch (err) {
      next(err);
    }
  },
);

// AI-REACH: read-state the app keeps as you use it. Nobody asks for it in words,
// and marking someone's notifications read on their behalf is not a favour.
// UI-REACH: compatibility door for workspace clients; the bell and account inbox mark the same row through /me/notifications.
orgsRouter.post(
  "/:slug/notifications/:id/read",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      // ROLE: any member (their own notifications)
      const id = req.params.id;
      if (!id) {
        res.status(400).json({ error: { code: "missing_id", message: "id required" } });
        return;
      }
      await notifications.markRead(id, req.session!.id);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

// AI-REACH: read-state, as above.
// UI-REACH: compatibility door for workspace clients; the account inbox owns read controls across workspaces through /me/notifications.
orgsRouter.post(
  "/:slug/notifications/read-all",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      // ROLE: any member (their own notifications)
      const count = await notifications.markAllRead(
        req.session!.id,
        req.tenant!.org.id,
      );
      res.json({ marked: count });
    } catch (err) {
      next(err);
    }
  },
);
