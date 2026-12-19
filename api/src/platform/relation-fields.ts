import { perReadRequest } from "../lib/request-context.js";
// Relation (entity-reference) fields. A field def of type='relation' stores a
// reference to another entity kind — the "link to another record" field. The
// stored VALUE is the target entity's id (in the metadata jsonb, like any custom
// field); at resolve time we look the target up and inject `<name>_label` with
// its title, so list rows + detail panels render a name, not a uuid. Read-only
// display — the stored id is never touched.
//
// Mirrors computed-fields.ts (same per-(org,kind) TTL cache + same
// fields/metadata injection), and hooks the SAME resolve points (lookup + list).
//
// Cycle safety: resolving a target runs the full lookup pipeline, which would
// re-enter this resolver. An AsyncLocalStorage depth guard resolves labels only
// at the top hop — a label's label is never needed and a relation cycle can't
// loop. (In practice the common target, core-locations:location, has no relation
// fields, so this is belt-and-braces.)

import { AsyncLocalStorage } from "node:async_hooks";
import { meta } from "../db/meta.js";
import { lookupMany } from "./entities.js";
import { list as listManifests } from "../modules/registry.js";
import type { ResolvedEntity } from "@cobblr/platform-contract";
import { coerceMetadata } from "@cobblr/platform-contract/entity-metadata";
import { ttlCache } from "../lib/ttl-cache.js";

interface RelDef {
  name: string;
  ref_kind: string;
  /** A column the module's own table holds (the kind declares it, type
   *  "relation"), not a field the workspace added: its value is on the record
   *  itself and its label stays out of metadata. */
  native?: boolean;
}

const TTL_MS = 5_000;
const cache = ttlCache<RelDef[]>(TTL_MS);
const relDepth = new AsyncLocalStorage<number>();

const nativeByKind = new Map<string, RelDef[]>();

export function clearRelationDefsCache(): void {
  cache.clear();
  nativeByKind.clear();
}

async function relationDefsFor(orgId: string, kind: string): Promise<RelDef[]> {
  const custom = await perReadRequest(`relation-defs:${orgId}:${kind}`, () => loadRelationDefsFor(orgId, kind));
  const native = nativeRelationDefsFor(kind);
  return native.length ? [...native, ...custom.filter((c) => !native.some((n) => n.name === c.name))] : custom;
}

/** The links a kind's own columns declare (`type: "relation"` with a
 *  `refKind`), so a column such as a task's project_id reads and groups as a
 *  link whichever module owns it. Read from the loaded manifests: no query. */
function nativeRelationDefsFor(kind: string): RelDef[] {
  const known = nativeByKind.get(kind);
  if (known) return known;
  const found = scanNativeRelationDefs(kind);
  nativeByKind.set(kind, found);
  return found;
}

function scanNativeRelationDefs(kind: string): RelDef[] {
  for (const m of listManifests()) {
    const k = (m.provides?.entityKinds ?? []).find((x) => x.id === kind);
    if (k) return k.fields.flatMap((f) => (f.type === "relation" && f.refKind ? [{ name: f.name, ref_kind: f.refKind, native: true }] : []));
  }
  return [];
}

async function loadRelationDefsFor(orgId: string, kind: string): Promise<RelDef[]> {
  const key = `${orgId}:${kind}`;
  return cache.get(key, async () => {
    let defs: RelDef[] = [];
    try {
      const rows = await meta
        .selectFrom("module_field_defs")
        .select(["name", "ref_kind"])
        .where("org_id", "=", orgId)
        .where("entity_kind", "=", kind)
        .where("type", "=", "relation")
        .where("ref_kind", "is not", null)
        .execute();
      defs = rows
        .filter((r): r is { name: string; ref_kind: string } => !!r.ref_kind)
        .map((r) => ({ name: r.name, ref_kind: r.ref_kind }));
    } catch (err) {
      console.error(`[relation-fields] defs query for ${key} failed:`, (err as Error).message);
      defs = [];
    }
    return defs;
  });
}

/** Inject `<name>_label` for each relation field on the entity, resolving the
 *  referenced target's title. No-op for kinds with no relation fields. Skips at
 *  depth > 0 so resolving a target can't recurse into another hop. */
export async function applyRelationFields(
  orgId: string,
  resolved: ResolvedEntity,
): Promise<ResolvedEntity> {
  if ((relDepth.getStore() ?? 0) > 0) return resolved;
  const defs = await relationDefsFor(orgId, resolved.kind);
  if (defs.length === 0) return resolved;

  const fields = resolved.fields;
  const metadata = coerceMetadata(fields.metadata);

  // Collect the (kind,id) refs to resolve — value lives in metadata (custom
  // fields) but tolerate a top-level value too.
  const refs: Array<{ kind: string; id: string; name: string }> = [];
  for (const d of defs) {
    const v = metadata[d.name] ?? fields[d.name];
    if (typeof v === "string" && v.trim()) refs.push({ kind: d.ref_kind, id: v, name: d.name });
  }
  if (refs.length === 0) return resolved;

  const targets = await relDepth.run(1, () =>
    lookupMany(orgId, refs.map((r) => ({ kind: r.kind, id: r.id }))),
  );
  const titleById = new Map(targets.map((t) => [`${t.kind}:${t.id}`, t.title]));

  const labels: Record<string, unknown> = {};
  const metaLabels: Record<string, unknown> = {};
  for (const r of refs) {
    const label = titleById.get(`${r.kind}:${r.id}`) ?? null;
    labels[`${r.name}_label`] = label;
    if (!defs.find((d) => d.name === r.name)?.native) metaLabels[`${r.name}_label`] = label;
  }

  return {
    ...resolved,
    fields: {
      ...fields,
      ...labels,
      metadata: { ...metadata, ...metaLabels },
    },
  };
}
