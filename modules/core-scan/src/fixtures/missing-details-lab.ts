// A workspace of filed bottles for the missing-details tests: the module's own
// migration on a real Postgres, the wine bundle's own fields, and records kept
// in memory behind platform(). Import it before any service: it sets platform()
// for the file, once.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect } from "kysely";
import { setPlatform, type Platform } from "@cobblr/platform-contract";
import { platformDouble } from "@cobblr/platform-contract/test-double";
import type { ResearchField } from "../services/product-research.js";

const pg = new PGlite();
/** Every statement sent to the workspace's database. */
export const statements: string[] = [];
const client = {
  async query(text: string, parameters: unknown[]) {
    statements.push(text);
    const got = await pg.query(text, parameters as never[]);
    return { ...got, command: text.trim().split(/\s+/)[0]!.toUpperCase(), rowCount: got.affectedRows ?? 0 };
  },
  release() {},
};
export const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as never }) });

export const KIND = "wine:item";
/** What the wine table is an instance of. */
const BASE_KIND = "inventory:part";
const BASE_MODULE = BASE_KIND.split(":")[0]!;
export const CODE = "898079001000";
export const NAME = "Educated Guess Cabernet Sauvignon Red Wine - 750ml Bottle";
/** A second product, for a bottle of something else. */
export const OTHER_CODE = "036000291452";
export const OTHER_NAME = "Old Mill Zinfandel Red Wine - 750ml Bottle";

export interface LabRecord {
  id: string;
  kind: string;
  title: string;
  retired?: boolean;
  fields: Record<string, unknown> & { metadata: Record<string, unknown> };
}
export const records = new Map<string, LabRecord>();
/** Ids in the order they were written to, by anything but a person's hand. */
export const writes: string[] = [];
export const history: Array<{ said: string; entityId: string; userId: string | null; text: string }> = [];
export const cache = new Map<string, unknown>();
/** What a test changes about who is asking and what was asked of the platform. */
export const lab = {
  role: "member" as string | null,
  mayUpdate: true,
  /** The wine table was made by hand: no bundle claims it. */
  handMade: false,
  hiddenFields: new Set<string>(),
  hiddenRecords: new Set<string>(),
  emptiedByPeople: new Map<string, Set<string>>(),
  cacheReads: 0,
  historyReads: 0,
};

type Handler = (ctx: { orgId: string; userId: string | null; args?: Record<string, unknown> }) => Promise<unknown>;
export const handlers = new Map<string, Handler>();
export const planners = new Map<string, Handler>();
export const undos = new Map<string, (result: unknown) => { action_id: string; args: Record<string, unknown> } | null>();
export const events = new Map<string, Array<(payload: unknown) => Promise<void>>>();

const merge = (id: string, patch: Record<string, unknown>) => {
  writes.push(id);
  Object.assign(records.get(id)!.fields.metadata, structuredClone(patch));
};

setPlatform(
  platformDouble({
    db: { meta: db },
    tenants: { getDb: async () => db, releaseIdleDb: async () => {} },
    ai: { chainFor: async () => ({ steps: [] }) },
    auth: {
      entityReader: async (_org: string, userId: string) => ({ userId, role: lab.role }),
      userHasCapability: async () => lab.mayUpdate,
    },
    recordAccess: { hiddenFrom: async (_org: string, _user: string, ids: readonly string[]) => new Set(ids.filter((id) => lab.hiddenRecords.has(id))) },
    instances: { madeBy: async () => new Map<string, string[]>(lab.handMade ? [] : [["wine", ["wine"]]]), configOf: async () => ({ item_noun: "bottle" }) },
    activity: {
      explain: async (line: { said: string; ref: { entityId: string }; userId?: string | null }) =>
        void history.push({ said: line.said, entityId: line.ref.entityId, userId: line.userId ?? null, text: JSON.stringify(line) }),
      fieldsPeopleEmptied: async (_org: string, p: { ids: readonly string[] }) => {
        lab.historyReads++;
        return new Map([...lab.emptiedByPeople].filter(([id]) => p.ids.includes(id)));
      },
    },
    sharedCache: {
      get: async (ns: string, key: string) => {
        lab.cacheReads++;
        return structuredClone(cache.get(`${ns}/${key}`) ?? null);
      },
      getMany: async (ns: string, keys: readonly string[]) => {
        lab.cacheReads++;
        return new Map(keys.flatMap((k) => (cache.has(`${ns}/${k}`) ? [[k, structuredClone(cache.get(`${ns}/${k}`))] as const] : [])));
      },
      put: async (ns: string, key: string, value: unknown) => void cache.set(`${ns}/${key}`, structuredClone(value)),
      del: async (ns: string, key: string) => void cache.delete(`${ns}/${key}`),
    },
    entities: {
      hiddenFields: async () => lab.hiddenFields,
      listScannableForOrg: async () => [{ kind: KIND, module: BASE_MODULE, instance: "wine" }],
      resolveKind: async (_org: string, kind: string) => (kind === KIND ? { base: "inventory:part", instance: "wine" } : { base: kind, instance: null }),
      updaterFor: () => ({ capability: "inventory:update-part" }),
      lookup: async (_org: string, _kind: string, id: string) => structuredClone(records.get(id) ?? null),
      listAll: async (_org: string, kind: string) => ({ items: structuredClone([...records.values()].filter((r) => r.kind === kind)), complete: true }),
      getWriter: async () => ({ update: async () => {}, mergeMetadata: async (_org: string, id: string, patch: Record<string, unknown>) => merge(id, patch) }),
      mergeMetadata: async (_org: string, _kind: string, id: string, patch: Record<string, unknown>) => (merge(id, patch), true),
    },
    actions: {
      registerHandler: (id: string, fn: Handler) => void handlers.set(id, fn),
      registerPlanner: (id: string, fn: Handler) => void planners.set(id, fn),
      registerUndo: (id: string, fn: never) => void undos.set(id, fn),
    },
    events: { on: (name: string, _module: string, fn: (payload: unknown) => Promise<void>) => void events.set(name, [...(events.get(name) ?? []), fn]) },
    sweeps: { register: () => {} },
  } as unknown as Platform),
);

// BOOT-READ-OK: only tests load this file
const wine = JSON.parse(readFileSync(new URL("../../../../bundles/wine.json", import.meta.url), "utf8")).manifest.provides_instances[0];
export const fields = wine.field_defs.map((d: { display_label: string }) => ({ ...d, label: d.display_label })) as ResearchField[];

/** The tables. Once per file. */
export async function build(): Promise<void> {
  await pg.exec(`
    create table core_scan_inbox_items (id uuid primary key, status text not null default 'pending', source_kind text, barcode_text text, suggested_name text, suggested_manufacturer text,
      suggested_metadata jsonb, suggested_candidates jsonb, ai_confidence numeric, target_kind text, target_entity_id uuid, created_at timestamptz not null default now(), updated_at timestamptz);
    create table core_scan_model_facts (kind text, model_key text, field text, value jsonb, source text, from_item_id uuid, updated_at timestamptz, primary key (kind, model_key, field));
    create table module_field_defs (org_id text, entity_kind text, name text, display_label text, type text, unit text, help text, choices jsonb, learns boolean, renderer text, field_role text, fact_scope text);
  `);
  await pg.exec(readFileSync(new URL("../../migrations/0049_missing_details.sql", import.meta.url), "utf8"));
}

/** Give a workspace the wine table. */
export async function workspace(orgId: string): Promise<string> {
  for (const f of fields) {
    await pg.query("insert into module_field_defs values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null, $10, null)", [orgId, KIND, f.name, f.label, f.type, f.unit ?? null, f.help ?? null, f.choices ? JSON.stringify(f.choices) : null, f.learns ?? null, f.field_role ?? null]);
  }
  return orgId;
}

/** Before each test: no records, nothing known, a member who may do it all. */
export async function empty(): Promise<void> {
  await pg.exec("delete from core_scan_inbox_items; delete from core_scan_model_facts; delete from core_scan_missing_details; delete from core_scan_missing_lookups; delete from module_field_defs;");
  records.clear();
  cache.clear();
  writes.length = 0;
  history.length = 0;
  statements.length = 0;
  Object.assign(lab, { role: "member", mayUpdate: true, handMade: false, hiddenFields: new Set(), hiddenRecords: new Set(), emptiedByPeople: new Map(), cacheReads: 0, historyReads: 0 });
}

let next = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;

/** A record of the wine table. With `barcode` it carries its own code. */
export function bottle(title: string, metadata: Record<string, unknown> = {}, barcode?: string): string {
  const id = uuid();
  records.set(id, { id, kind: KIND, title, fields: { name: title, ...(barcode ? { barcode } : {}), metadata } });
  return id;
}

/** A scan row: waiting, or the one a record was filed from. */
export async function scanned(over: { record?: string; code?: string | null; name?: string; daysAgo?: number } = {}): Promise<string> {
  const id = uuid();
  const meta = { source: "upcitemdb", ...(over.record ? { filed_into: { module: BASE_MODULE, instance: "wine", kind: KIND } } : {}) };
  const candidates = [{ module: BASE_MODULE, instance: "wine", kind: KIND, label: "Wine", from_bundle: "wine", fields: {} }];
  await pg.query(
    "insert into core_scan_inbox_items (id, status, barcode_text, suggested_name, suggested_metadata, suggested_candidates, source_kind, target_kind, target_entity_id, created_at, suggested_manufacturer) values ($1, $2, $3, $4, $5, $6, 'barcode', $7, $8, $9, $10)",
    [id, over.record ? "resolved" : "pending", over.code === undefined ? CODE : over.code, over.name ?? NAME, JSON.stringify(meta), JSON.stringify(candidates), over.record ? "inventory:part" : null, over.record ?? null, new Date(Date.now() - (over.daysAgo ?? 0) * 86_400_000).toISOString(), over.name ? null : "Educated Guess"],
  );
  return id;
}

/** File a waiting scan as a new record. */
export async function fileScan(scanId: string, title: string): Promise<string> {
  const id = bottle(title);
  await pg.query("update core_scan_inbox_items set status = 'resolved', target_kind = 'inventory:part', target_entity_id = $2, suggested_metadata = suggested_metadata || $3::jsonb where id = $1", [scanId, id, JSON.stringify({ filed_into: { module: BASE_MODULE, instance: "wine", kind: KIND } })]);
  return id;
}

/** A valid code for the n-th made-up product. */
export function codeFor(n: number): string {
  const body = `0400000${String(n).padStart(4, "0")}`;
  const sum = [...body].reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

/** A bottle scanned and filed a month ago. */
export async function filed(title: string, metadata: Record<string, unknown> = {}, scan: { code?: string | null; name?: string } = {}): Promise<string> {
  const id = bottle(title, metadata);
  await scanned({ record: id, daysAgo: 30, ...scan });
  return id;
}

/** A person's own hand on a field: its value, and the stamp that says so. */
export function typed(id: string, field: string, value: unknown): void {
  const m = records.get(id)!.fields.metadata;
  m[field] = value;
  m.field_provenance = { ...(m.field_provenance as object | undefined), [field]: { by: "person", from: "card", at: "2026-12-01T10:00:00Z" } };
}

/** What the instance knows of a product: a value per field, from one site. */
export function known(code: string, values: Record<string, string | number>, host = "shop.example"): void {
  const asked_at = new Date().toISOString();
  cache.set(`product-facts/${code.padStart(14, "0")}`, {
    wine: Object.fromEntries(Object.entries(values).map(([f, value]) => [f, { value, sites: [{ host, url: `https://${host}/p`, words: "" }], others: [], asked_at }])),
  });
}

export const valuesOf = (id: string): Record<string, unknown> => {
  const { field_provenance: _stamps, ...values } = records.get(id)!.fields.metadata;
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null && v !== undefined));
};
export const rowsIn = async (table: "core_scan_missing_details" | "core_scan_missing_lookups"): Promise<number> =>
  Number((await pg.query<{ n: string }>(`select count(*)::text as n from ${table}`)).rows[0]!.n);
