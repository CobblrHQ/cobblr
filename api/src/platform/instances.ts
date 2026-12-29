import { matchByLabel } from "@cobblr/platform-contract/said-names";
// Module instances service. A workspace can install one module
// multiple times under different instance names; this is the platform
// service that creates / lists / deletes those rows and exposes
// helpers other code paths (route resolution, registry sync) use.
//
// See docs/architecture/instances.md for the full design.

import { hiddenFromThisRequest, privateListIds, retireListRestriction } from "./record-access.js";
import { sql } from "kysely";
import { perRequest } from "../lib/request-context.js";
import { applyContributedFieldDefsToCollection } from "./contributed-fields.js";
import { meta } from "../db/meta.js";
import { perReadRequest } from "../lib/request-context.js";
import { canonicalModuleName, getEntry } from "../modules/registry.js";
import { getTenantDb } from "../db/tenant.js";
import { deleteOverride, getOverrideConfig, upsertOverride } from "./entity-kind-overrides.js";
import { fillItemNounIfAbsent } from "./override-config-merge.js";
import { removeNavMember } from "./nav-headings.js";
import { singularize, pluralize } from "../lib/inflect.js";
import { bumpWorkspaceShape } from "./workspace-shape.js";
import * as activity from "./activity.js";

/** What a person did, kept: a list or table they made is an intent the
 *  activity log carries (#3254), so a trial can later be read back as "made a
 *  Spices list" and offered to a real account. A bundle's instances are the
 *  bundle's own intent (bundle_installed) and are not logged here. Never
 *  fails the birth: a ledger row is worth less than the table. */
export async function logInstanceCreated(orgId: string, inst: ModuleInstance, how: { source: "created" | "promoted"; category?: string }): Promise<void> {
  try {
    await activity.log({
      orgId,
      action: "instance_created",
      ref: { module: null, entityType: "instance", entityId: inst.id },
      diff: { module_name: inst.module_name, instance_name: inst.instance_name, display_name: inst.display_name, ...how },
    });
  } catch (err) {
    console.error(`[instances] activity log for ${inst.instance_name} failed:`, (err as Error)?.message ?? err);
  }
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export interface ModuleInstance {
  id: string;
  is_private?: boolean;
  org_id: string;
  module_name: string;
  instance_name: string;
  display_name: string;
  is_default: boolean;
  /** The workspace's designated catch-all for this module — where a scan that
   *  matches no table in particular lands, to then be told apart by its category.
   *  At most one per (org, module); unset everywhere = use the default instance. */
  is_scan_fallback: boolean;
  config: Record<string, unknown>;
  created_at: Date;
}

export interface CreateInstanceArgs {
  orgId: string;
  moduleName: string;
  instanceName: string;
  displayName: string;
  isDefault?: boolean;
  config?: Record<string, unknown>;
}

/** Validate the slug + the module supports multi-instance. Throws on
 *  failure with a code the route layer maps to 400/409. */
function validateInstanceCreate(args: CreateInstanceArgs): void {
  if (!SLUG_RE.test(args.instanceName)) {
    throw Object.assign(
      new Error(`Instance name '${args.instanceName}' must be lowercase letters/digits/hyphens.`),
      { code: "invalid_slug" },
    );
  }
  const entry = getEntry(args.moduleName);
  if (!entry) {
    throw Object.assign(
      new Error(`Module '${args.moduleName}' isn't registered with the platform.`),
      { code: "unknown_module" },
    );
  }
  // Default install (is_default=true) always allowed regardless of
  // instanceability — every module's first install is the default.
  // Subsequent installs only allowed for 'multi' modules.
  if (!args.isDefault && entry.manifest.instanceability !== "multi") {
    throw Object.assign(
      new Error(
        `Module '${args.moduleName}' declares instanceability='single' — only one instance per workspace.`,
      ),
      { code: "module_is_single_instance" },
    );
  }
}

/** Create a workspace_module_instances row. Used by enableModuleForOrg
 *  for the default install and by the user-facing "+ New thing" funnel
 *  for additional instances. */
export async function createInstance(args: CreateInstanceArgs): Promise<ModuleInstance> {
  args = { ...args, moduleName: canonicalModuleName(args.moduleName) };
  validateInstanceCreate(args);
  const inserted = await meta
    .insertInto("workspace_module_instances")
    .values({
      org_id: args.orgId,
      module_name: args.moduleName,
      instance_name: args.instanceName,
      display_name: args.displayName,
      is_default: args.isDefault ?? false,
      config: sql`${JSON.stringify(args.config ?? {})}::jsonb` as never,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  // A new collection is a new menu entry and a new filing destination.
  await bumpWorkspaceShape(args.orgId);
  // And its items carry the fields modules contribute to the kind they are
  // (Who has it on a collection of assets), from the moment it exists.
  if (!args.isDefault) {
    await applyContributedFieldDefsToCollection(args.orgId, args.moduleName).catch((err) =>
      console.error(`[instances] contributed fields for ${args.instanceName} failed`, err),
    );
  }
  return inserted as ModuleInstance;
}

/** List all instances for a workspace, optionally filtered by module. */
export async function listInstances(
  orgId: string,
  moduleName?: string,
): Promise<ModuleInstance[]> {
  let q = meta
    .selectFrom("workspace_module_instances")
    .selectAll()
    .where("org_id", "=", orgId);
  if (moduleName) q = q.where("module_name", "=", canonicalModuleName(moduleName));
  const hidden = await hiddenFromThisRequest(orgId);
  const privateIds = await privateListIds(orgId);
  // registry-filter-ok: a list hidden by its audience is absent; this does not select kinds by routing shape.
  return ((await q.orderBy("module_name").orderBy("created_at").execute()) as ModuleInstance[]).filter((row) => !hidden.has(row.id) && !hidden.has(row.instance_name)).map((row) => privateIds.has(row.id) ? { ...row, is_private: true } : row);
}

/**
 * Designate this instance as its module's scan fallback — the catch-all a scan
 * lands in when it matches no table in particular, to then be told apart by its
 * category rather than by being flung at a near-synonym table.
 *
 * Exclusive per (org, module): clearing the previous holder and setting the new
 * one happen in ONE transaction, because a partial unique index means "two
 * fallbacks" isn't a bad state we'd have to reconcile later — it's a constraint
 * violation that would fail the request halfway.
 */
export async function setScanFallback(orgId: string, instanceName: string): Promise<ModuleInstance> {
  const row = await meta.transaction().execute(async (trx) => {
    const inst = await trx
      .selectFrom("workspace_module_instances")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("instance_name", "=", instanceName)
      .executeTakeFirst();
    if (!inst) throw Object.assign(new Error("instance not found"), { code: "instance_not_found" });
    await trx
      .updateTable("workspace_module_instances")
      .set({ is_scan_fallback: false })
      .where("org_id", "=", orgId)
      .where("module_name", "=", inst.module_name)
      .execute();
    const row = await trx
      .updateTable("workspace_module_instances")
      .set({ is_scan_fallback: true })
      .where("id", "=", inst.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return row as ModuleInstance;
  });
  // Where an unmatched scan files moved: the scan menu is part of the shape.
  await bumpWorkspaceShape(orgId);
  return row;
}

/** Look up a single instance by (org, instance_name). The instance_name
 *  is workspace-unique across all modules (the funnel UI enforces it
 *  at create time) so the module_name isn't needed for the lookup. */
export async function getInstance(
  orgId: string,
  instanceName: string,
): Promise<ModuleInstance | null> {
  return perReadRequest(`instance:${orgId}:${instanceName}`, async () => {
    const row = await meta
      .selectFrom("workspace_module_instances")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("instance_name", "=", instanceName)
      .executeTakeFirst();
    return row && !(await hiddenFromThisRequest(orgId)).has(row.id) && !(await hiddenFromThisRequest(orgId)).has(row.instance_name) ? row as ModuleInstance : null;
  });
}

/** Delete a non-default instance. Default instances live + die with
 *  the module's enable/disable lifecycle; they can't be deleted
 *  individually. The caller is responsible for cleaning up the
 *  module's tenant-side rows (DELETE WHERE instance='<name>') —
 *  this is module-specific and the platform doesn't know which
 *  tables exist. */
export async function deleteInstance(
  orgId: string,
  instanceName: string,
): Promise<void> {
  const row = await getInstance(orgId, instanceName);
  if (!row) {
    throw Object.assign(new Error("Instance not found."), { code: "not_found" });
  }
  if (row.is_default) {
    throw Object.assign(
      new Error(`Cannot delete the default instance '${instanceName}' — disable the module instead.`),
      { code: "cannot_delete_default" },
    );
  }
  await retireListRestriction(orgId, row.id);
  await meta
    .deleteFrom("workspace_module_instances")
    .where("id", "=", row.id)
    .execute();
  await bumpWorkspaceShape(orgId);
}

type TenantQuery = { executeQuery: (s: unknown) => Promise<{ rows: Array<Record<string, unknown>> }> };

/** The module's tenant tables that carry an `instance` column: the only ones an
 *  instance's rows can live in, in a stable order. Teardown deletes from these
 *  and nothing else; the row count reads these and nothing else, so the two
 *  agree on what "this instance's data" means. */
async function instanceTables(tdb: TenantQuery, prefix: string): Promise<string[]> {
  const { rows } = await tdb.executeQuery(
    sql`select table_name from information_schema.columns where table_schema='public' and table_name like ${prefix + "%"} and column_name = 'instance' order by table_name`.compile(
      tdb as never,
    ),
  );
  return rows.map((r) => String(r.table_name));
}

/** How many rows, across every table of its module that scopes by instance,
 *  belong to this instance: the exact number a teardown would delete. Null when
 *  the instance is missing or its module owns no tables. Unlike the module's
 *  registered item counter this includes archived records and side tables
 *  (moves, units), which is the number that matters before removing anything. */
export async function instanceRowCount(orgId: string, instanceName: string): Promise<number | null> {
  const inst = await getInstance(orgId, instanceName);
  if (!inst) return null;
  const entry = getEntry(inst.module_name);
  if (!entry?.manifest.schema) return null;
  const tdb = (await getTenantDb(orgId)) as unknown as TenantQuery;
  let total = 0;
  for (const table of await instanceTables(tdb, entry.manifest.schema.tablePrefix)) {
    const { rows } = await tdb.executeQuery(
      sql`select count(*)::int as n from ${sql.ref(table)} where instance = ${instanceName}`.compile(tdb as never),
    );
    total += Number(rows[0]?.n ?? 0);
  }
  return total;
}

/** Full teardown of a NON-default instance: its tenant-side data rows, its
 *  `workspace_module_instances` row, and its nav/presentation override. Shared by
 *  the DELETE /instances/:name route AND bundle uninstall (refcount teardown).
 *  Best-effort on the tenant data (orphaned rows beat a half-deleted instance).
 *  No-op when the instance is missing or is the default. */
/** The other half of enable's default-instance insert. Enable makes the
 *  module's default collection (idempotently, so every enable re-makes it); a
 *  disable left it behind, so turning a module on and off again did not give
 *  back the workspace you had: the empty collection stayed in every listing
 *  and every destination picker. This takes it away when it holds nothing.
 *  Records are never touched: a collection that holds any, or whose count
 *  cannot be read, stays exactly as it is. */
export async function releaseEmptyDefaultInstance(orgId: string, moduleName: string): Promise<boolean> {
  const inst = await meta
    .selectFrom("workspace_module_instances")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("module_name", "=", moduleName)
    .where("is_default", "=", true)
    .executeTakeFirst();
  if (!inst) return false;
  const count = await countInstanceItems(orgId, moduleName, inst.instance_name);
  if (count !== null && count > 0) return false;
  // A module that keeps no count of items cannot say it holds nothing, but a
  // collection nobody has renamed or reshaped is only scaffolding enable will
  // make again; one a person has customised stays.
  if (count === null && Object.keys(await getOverrideConfig(orgId, "instance", `${moduleName}:${inst.instance_name}`)).length > 0) return false;
  await retireListRestriction(orgId, inst.id);
  await meta.deleteFrom("workspace_module_instances").where("id", "=", inst.id).execute();
  await deleteOverride(orgId, "instance", `${moduleName}:${inst.instance_name}`);
  await removeNavMember(orgId, "instance", inst.instance_name);
  await bumpWorkspaceShape(orgId);
  return true;
}

export async function tearDownInstance(orgId: string, instanceName: string): Promise<void> {
  const inst = await getInstance(orgId, instanceName);
  if (!inst || inst.is_default) return;
  await retireListRestriction(orgId, inst.id, true);
  const entry = getEntry(inst.module_name);
  if (entry?.manifest.schema) {
    const prefix = entry.manifest.schema.tablePrefix;
    try {
      const tdb = (await getTenantDb(orgId)) as unknown as TenantQuery;
      // Only the module's tables that HAVE an instance column. The loop used
      // to run `delete ... where instance = ...` over every prefixed table in
      // information_schema order and die on the first one without the column,
      // having already deleted from the ones before it: a partial teardown
      // whose extent depended on catalog order (#2889, staging, 2026-09-13).
      for (const table of await instanceTables(tdb, prefix)) {
        // Bind the instance value rather than interpolate it; quote the table
        // name via sql.ref (it's from information_schema, prefix-filtered).
        // (Audit 2026-06-26 P2.) Each table on its own: one failure is logged
        // and the rest still run, so what remains is never catalog-order luck.
        try {
          await tdb.executeQuery(sql`delete from ${sql.ref(table)} where instance = ${instanceName}`.compile(tdb as never));
        } catch (err) {
          console.error(`[instances] tenant cleanup for ${inst.module_name}/${instanceName}: ${table} failed:`, err);
        }
      }
    } catch (err) {
      console.error(`[instances] tenant cleanup for ${inst.module_name}/${instanceName} failed:`, err);
    }
  }
  await retireListRestriction(orgId, inst.id);
  await meta.deleteFrom("workspace_module_instances").where("id", "=", inst.id).execute();
  await deleteOverride(orgId, "instance", `${inst.module_name}:${instanceName}`);
  // Drop any navbar-menu (heading) membership for this instance. Without this a
  // deleted category leaves a dangling member row that would silently RESURRECT
  // the category into the menu if a same-named instance is later created.
  await removeNavMember(orgId, "instance", instanceName);
  await bumpWorkspaceShape(orgId);
}


// ── Per-instance item counters (multi-instance nav cleanup) ──────────
// A multi-instance module registers a counter so the kernel can ask "how many
// primary items live in (org, instance)?" without knowing the module's tables.
// Used to hide an auto-created default instance that's empty once the workspace
// has named instances. See web/src/components/useNavModules.ts.
//
// Two numbers, because a list leaves things out: `held` is every record the
// collection holds, `listed` is what opening it shows (nothing archived, sold,
// lost or folded under another). A module whose list hides nothing gives one.
// A person is told `listed`; anything that would take a collection away asks
// `held`, since a sold thing is still a record.
type ItemCounter = (orgId: string, instanceName: string) => Promise<number>;
const itemCounters = new Map<string, { held: ItemCounter; listed: ItemCounter }>();

export function registerItemCounter(moduleName: string, held: ItemCounter, listed: ItemCounter = held): void {
  itemCounters.set(moduleName, { held, listed });
}

/** Shallow-merge a patch into an instance's entity-kind-override config (the
 *  meta-side blob resolveInstance surfaces on req.instanceConfig). One atomic
 *  upsert — the merge happens IN Postgres (`config || patch`), so a concurrent
 *  writer (a user renaming the noun, another latch) can never be clobbered by
 *  a read-modify-write race. Backs platform().instances.patchDerivedConfig —
 *  the seam a module uses to latch a derived signal (inventory's
 *  `stock_latched`) meta-side. Cheap and idempotent. */
export async function patchInstanceDerivedConfig(
  orgId: string,
  moduleName: string,
  instanceName: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const targetId = `${moduleName}:${instanceName}`;
  const patchJson = JSON.stringify(patch);
  await meta
    .insertInto("entity_kind_overrides")
    .values({
      org_id: orgId,
      target_kind: "instance",
      target_id: targetId,
      display_label: null,
      display_label_plural: null,
      icon: null,
      hidden: false,
      nav_order: null,
      config: sql`${patchJson}::jsonb` as never,
    })
    .onConflict((c) =>
      c.columns(["org_id", "target_kind", "target_id"]).doUpdateSet({
        config: sql`coalesce(entity_kind_overrides.config, '{}'::jsonb) || ${patchJson}::jsonb` as never,
        updated_at: new Date(),
      }),
    )
    .execute();
}

/** Every primary item (org, module, instance) holds, gone ones included.
 *  null = the module registered no counter, or the count failed — never
 *  breaks the list. */
export function countInstanceItems(orgId: string, moduleName: string, instanceName: string): Promise<number | null> {
  return countWith("held", orgId, moduleName, instanceName);
}

/** The two counts a list of collections answers with: what opening one shows,
 *  and what it holds. */
export async function instanceCounts(orgId: string, moduleName: string, instanceName: string): Promise<{ item_count: number | null; held_count: number | null }> {
  const c = itemCounters.get(moduleName);
  const held = await countWith("held", orgId, moduleName, instanceName);
  // Nothing held is nothing listed, and one read says so.
  if (!c || c.listed === c.held || held === 0) return { item_count: held, held_count: held };
  return { item_count: await countWith("listed", orgId, moduleName, instanceName), held_count: held };
}

async function countWith(which: "held" | "listed", orgId: string, moduleName: string, instanceName: string): Promise<number | null> {
  const fn = itemCounters.get(moduleName)?.[which];
  if (!fn) return null;
  try {
    return await fn(orgId, instanceName);
  } catch (err) {
    console.error(
      `[instances] item count failed for ${moduleName}/${instanceName}:`,
      (err as Error).message,
    );
    return null;
  }
}

// ─────────────────────── provisioning (the full birth) ─────────────
//
// Extracted from the POST /instances route body so the
// platform:create-instance action handler and the route share ONE
// implementation. The route's body was more than createInstance(): the
// module-enabled check, the workspace-wide name-collision check, and the
// presentation-override seed that gives the new instance its nav label and
// item noun. A caller that skipped the seed would create instances with no
// nav presence and a fallback noun — the UI-depth failure — so the whole
// birth lives here, once.

export type ProvisionInstanceResult =
  | { ok: true; instance: ModuleInstance }
  | {
      ok: false;
      code:
        | "module_not_enabled"
        | "instance_name_taken"
        | "invalid_slug"
        | "unknown_module"
        | "module_is_single_instance";
      message: string;
    };

export async function provisionInstance(args: {
  orgId: string;
  moduleName: string;
  instanceName: string;
  displayName: string;
}): Promise<ProvisionInstanceResult> {
  args = { ...args, moduleName: canonicalModuleName(args.moduleName) };
  // Confirm the module is enabled for the workspace before creating an
  // instance of it.
  const enabled = await meta
    .selectFrom("org_modules")
    .select("module_name")
    .where("org_id", "=", args.orgId)
    .where("module_name", "=", args.moduleName)
    .executeTakeFirst();
  if (!enabled) {
    return {
      ok: false,
      code: "module_not_enabled",
      message: `Module '${args.moduleName}' isn't enabled for this workspace. Enable it first.`,
    };
  }
  // Confirm the instance_name doesn't collide with another instance
  // (workspace-unique across all modules).
  const collision = await getInstance(args.orgId, args.instanceName);
  if (collision) {
    return {
      ok: false,
      code: "instance_name_taken",
      message: `Instance name '${args.instanceName}' is already used by ${collision.module_name}.`,
    };
  }
  let created: ModuleInstance;
  try {
    created = await createInstance({
      orgId: args.orgId,
      moduleName: args.moduleName,
      instanceName: args.instanceName,
      displayName: args.displayName,
      isDefault: false,
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "invalid_slug" || code === "unknown_module" || code === "module_is_single_instance") {
      return { ok: false, code, message: (err as Error).message };
    }
    throw err;
  }
  // Seed a presentation override row so the new instance shows up in the
  // nav with its display name AND carries its own item noun. The noun
  // defaults from the collection name ("Films" → "Film"/"Films"), so a
  // skinnable module's UI never has to fall back to its hardcoded word
  // ("part"). It's a default the user can fix in the instance settings —
  // see docs/design-decisions/one-record-substrate.md.
  const targetId = `${args.moduleName}:${args.instanceName}`;
  const itemNoun = singularize(args.displayName);
  // insertOnly protects a user's own rename, but it used to skip the whole row
  // when one already existed - so an instance whose override was created by
  // anything else (an icon, a nav position) never got a noun at all, and its
  // pages read the module's internal word forever. Fill the gap without
  // touching a word somebody already chose.
  const existing = await getOverrideConfig(args.orgId, "instance", targetId);
  const config = fillItemNounIfAbsent(existing, {
    itemNoun,
    itemNounPlural: pluralize(itemNoun),
  });
  await upsertOverride({
    orgId: args.orgId,
    targetKind: "instance",
    targetId,
    displayLabel: args.displayName,
    config,
    insertOnly: true,
  });
  // insertOnly leaves an EXISTING row alone entirely, so if the noun was the
  // thing missing, write it on its own.
  if (config !== existing) {
    await upsertOverride({ orgId: args.orgId, targetKind: "instance", targetId, config });
  }
  await logInstanceCreated(args.orgId, created, { source: "created" });
  return { ok: true, instance: created };
}

/** One instance's configuration as its module sees it: the instance row's own
 *  config under the presentation override a bundle wrote (item noun, qty unit,
 *  its parent collection). The one merge both the request middleware and a
 *  module working outside a request (a boot heal) read, so the two cannot
 *  disagree about what an instance is. Null when there is no such instance. */
export async function instanceConfig(orgId: string, instanceName: string): Promise<{ module_name: string; config: Record<string, unknown> } | null> {
  return perRequest(`instance-config:${orgId}:${instanceName}`, async () => {
    const inst = await getInstance(orgId, instanceName);
    if (!inst) return null;
    const overrideCfg = await getOverrideConfig(orgId, "instance", `${inst.module_name}:${inst.instance_name}`);
    return { module_name: inst.module_name, config: { ...((inst.config as Record<string, unknown> | null) ?? {}), ...(overrideCfg ?? {}) } };
  });
}

export async function findInstance(
  orgId: string,
  said: string,
): Promise<{ name: string; label: string; module: string } | { error: string }> {
  const instances = await listInstances(orgId);
  const candidates = instances.map((i) => ({
    label: i.display_name ?? i.instance_name,
    name: i.instance_name,
    module: i.module_name,
  }));
  const byName = candidates.filter((c) => c.name === said.trim().toLowerCase());
  if (byName.length === 1) return byName[0]!;
  const hit = matchByLabel(said, candidates);
  if (!hit) return { error: `no list called "${said}" — see get_workspace_setup (instances)` };
  if ("ambiguous" in hit) {
    return { error: `"${said}" could be ${hit.ambiguous.map((a) => `"${a.label}"`).join(" or ")} — which one?` };
  }
  return hit;
}
