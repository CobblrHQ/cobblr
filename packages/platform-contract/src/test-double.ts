// The platform() a unit test stands in for (#8966). A test that mocked
// platform() by hand built the object it needed, member by member, so a
// kernel primitive added later was missing from every one of them: an entries
// list that started to fan out through platform().db.fanOut threw inside a
// test's mock and answered an HTML error page, and nothing said why. A test
// hands its parts here instead, and every primitive that has a working stand-in
// arrives with it: add the next one to DEFAULTS, once.
import { mapLimit } from "@cobblr/platform-contract/map-limit";
import { setPlatform } from "@cobblr/platform-contract/platform-runtime";
import type { Platform } from "./platform.js";
import { assertSweepIsNarrow, type TenantSweepPass } from "@cobblr/platform-contract/sweeps";

/** As many branches as a server's pool of five leaves a fan-out. */
const FAN_OUT_SHARE = 3;

const DEFAULTS = {
  auth: { userHasRole: async () => false },
  entities: { hiddenFields: async () => new Set<string>() },
  printForms: { layout: async () => null },
  exclusive: {
    serial: <T>(_name: string, work: () => Promise<T>): Promise<T> => work(),
    run: async (_name: string, work: () => Promise<void>) => { await work(); return { ran: true as const }; },
  },
  activity: { fieldsPeopleEmptied: async () => new Map<string, Set<string>>(), context: () => ({ orgId: null, chainId: null, reason: null }), decision: <T>(_rule: string, fn: () => T): T => fn(), explain: async (line: import("./story.js").ExplainedLine, persist?: (line: import("./story.js").ExplainedLine) => Promise<void>): Promise<void> => { if (persist) await persist(line); }, chain: <T>(fn: () => T, _id?: string): T => fn() },
  deletedRecords: { exclusive: <T>(_orgId: string, _kind: string, _id: string, work: () => Promise<T>) => work() },
  fields: { hiddenNative: async () => [] as string[] },
  // Tables a person made by hand.
  instances: { madeBy: async () => new Map<string, string[]>() },
  db: {
    fanOut: <T, R>(_orgId: string, items: readonly T[], fn: (item: T, i: number) => Promise<R>) => mapLimit(items, FAN_OUT_SHARE, fn),
    share: <R>(_orgId: string, fn: () => Promise<R>) => fn(),
  },
  // A workspace where nothing is on hold.
  blocks: { on: async () => [], read: async () => ({ blocks: [], unchecked: [] }) },
  // Nobody stands at the machine: a question is asked and never answered.
  roomQuestions: {
    ask: async () => ({ id: "00000000-0000-4000-8000-000000000000" }),
    withdraw: async () => undefined,
    open: async () => [],
    onOutcome: () => undefined,
  },
  // A workspace that restricts nothing.
  recordAccess: {
    changed: async () => undefined,
    listSubject: async () => null,
    enforcingRead: async <T>(_orgId: string | null, db: unknown, read: (db: unknown) => Promise<T>) => read(db),
    unreadableFields: async () => new Set<string>(),
    assertPaperReadable: async () => undefined,
    pdfLeaves: async (_orgId: string, _refs: unknown, pdf: Uint8Array) => pdf,
    logExport: async () => undefined,
    labelsOf: async () => new Map(),
    hiddenFrom: async () => new Set<string>(),
    heldInside: async () => new Set<string>(),
  },
};

/** Every platform() namespace, as the contract's Platform interface lists
 *  them; a-module-still-loads-in-a-test-double-after-a-new-registrar holds the
 *  two equal. */
export const PLATFORM_NAMESPACES = [
  "vault",
  "recordAccess",
  "deletedRecords",
  "dispositions",
  "money",
  "activity",
  "events",
  "tenants",
  "orgs",
  "resolvables",
  "db",
  "entities",
  "actions",
  "panels",
  "parts",
  "appSources",
  "live",
  "templates",
  "wires",
  "health",
  "recurrence",
  "calendar",
  "blocks",
  "printForms",
  "addresses",
  "queue",
  "exclusive",
  "numberChecks",
  "sweeps",
  "sharedCache",
  "notifications",
  "outboundEmail",
  "integrations",
  "ai",
  "units",
  "nav",
  "edge",
  "connections",
  "services",
  "egress",
  "auth",
  "roomQuestions",
  "pairings",
  "placement",
  "categoryAxis",
  "tags",
  "fields",
  "catalogs",
  "files",
  "instances",
  "scan",
  "shares",
  "devices",
  "entitlements",
  "tidy",
  "metering",
  "telemetry",
  "accounts",
  "http",
  "hostedPanels",
] as const;

/** A namespace answers any register* member the test did not give with a
 *  no-op (#9586). A module registers what it offers when it loads, so a test
 *  that does not care about one registrar never names it, and the kernel's
 *  next registrar does not break every double that predates it: inventory's
 *  first registerRecordCheck failed a test whose double named three others,
 *  and only a merge set said so. Anything else the test did not give stays
 *  absent, as before, and so does a namespace it did not give. */
function withRegistrars(own: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(own, {
    get(target, key, receiver) {
      if (typeof key === "string" && key.startsWith("register") && !(key in target)) {
        const noop = () => {};
        target[key] = noop;
        return noop;
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

const checkedSweeps = new WeakSet<object>();
const kept: Array<{ record: string; name: string; payload: Record<string, unknown>; delivery?: import("./activity-and-events.js").EventDelivery }> = [];

/** A platform() for a test: its own parts, over the stand-ins every test gets.
 *  A namespace the test gives keeps the stand-ins it did not name. The parts
 *  are filled in place and handed back, so a test that keeps its fake and
 *  changes it later (setPlatform(fake), then fake.entities.x = …) still
 *  changes what the code reads. */
export function platformDouble<T extends object>(parts: T): T & Platform {
  const out = parts as Record<string, unknown>;
  for (const [name, members] of Object.entries(DEFAULTS)) {
    const own = out[name] as Record<string, unknown> | undefined;
    if (!own) out[name] = { ...members };
    else for (const [key, value] of Object.entries(members)) if (!(key in own)) own[key] = value;
  }
  // The real scheduler refuses a frequent pass that opens every workspace, so a test's own register does too.
  const sweeps = out.sweeps as Record<string, unknown> | undefined;
  if (sweeps && Object.hasOwn(sweeps, "register") && !checkedSweeps.has(sweeps)) {
    checkedSweeps.add(sweeps);
    const own = sweeps.register as (pass: TenantSweepPass) => unknown;
    sweeps.register = (pass: TenantSweepPass) => { assertSweepIsNarrow(pass); return own(pass); };
  }
  // Older writer tests stand in a database's business tables. Save their
  // events in this double until the postcommit flush, rather than asking that
  // fake to implement platform storage. Queue durability tests supply the real
  // keep/flush implementations explicitly.
  const events = (out.events ??= {}) as Record<string, unknown>;
  // platform() getters may construct a fresh double on each call. The queue
  // belongs to the fake workspace, rather than that temporary object.
  if (!("keep" in events)) events.keep = async (_trx: unknown, record: string, name: string, payload: Record<string, unknown>) => {
    const delivery = typeof events.stage === "function" ? await (events.stage as (trx: unknown, name: string, payload: unknown) => Promise<import("./activity-and-events.js").EventDelivery | undefined>)(_trx, name, payload) : undefined;
    kept.push({ record, name, payload, delivery });
  };
  if (!("flush" in events)) events.flush = async (orgId: string, _db: unknown, records?: readonly string[]) => {
    for (let i = 0; i < kept.length;) {
      const event = kept[i]!;
      if (event.payload.orgId !== orgId || (records && !records.includes(event.record))) { i++; continue; }
      if (typeof events.emit === "function") await (events.emit as (name: string, payload: unknown, delivery?: import("./activity-and-events.js").EventDelivery) => Promise<void>)(event.name, event.payload, ...(event.delivery ? [event.delivery] : []));
      kept.splice(i, 1);
    }
  };
  // A test's own cache answers many keys as it answers one.
  const cache = out.sharedCache as Record<string, unknown> | undefined;
  if (cache && typeof cache.get === "function" && !("getMany" in cache)) {
    cache.getMany = async (namespace: string, keys: readonly string[]) => {
      const get = cache.get as (namespace: string, key: string) => Promise<unknown>;
      const held = await Promise.all(keys.map(async (k) => [k, await get(namespace, k)] as const));
      return new Map(held.filter(([, v]) => v !== null && v !== undefined));
    };
  }
  // A test that stands in a single lookup gets the batched one from it: an
  // entries list that moved from lookup per record to lookupMany (#9021)
  // threw inside every test that faked only lookup. Read at call time, so a
  // test that swaps its lookup later is still the one asked.
  const entities = out.entities as Record<string, unknown> | undefined;
  if (entities && typeof entities.lookup === "function" && !("lookupMany" in entities)) {
    entities.lookupMany = async (orgId: string, refs: ReadonlyArray<{ kind: string; id: string }>, viewer?: unknown) => {
      const lookup = entities.lookup as (o: string, k: string, i: string, v?: unknown) => Promise<Record<string, unknown> | null>;
      const found = await Promise.all(refs.map(async (r) => {
        const e = await lookup(orgId, r.kind, r.id, viewer);
        return e ? { ...e, kind: (e.kind as string | undefined) ?? r.kind, id: (e.id as string | undefined) ?? r.id } : null;
      }));
      return found.filter((e) => e !== null);
    };
  }
  if (entities && typeof entities.lookup === "function" && !("snapshot" in entities)) {
    entities.snapshot = async (orgId: string, kind: string, id: string) => {
      const lookup = entities.lookup as (o: string, k: string, i: string) => Promise<{ id?: string; fields?: Record<string, unknown> } | null>;
      const row = await lookup(orgId, kind, id);
      return row ? { id: row.id ?? id, ...(row.fields ?? {}) } : null;
    };
  }
  // No module brings a command (registerCommand itself is a no-op, below).
  const actions = out.actions as Record<string, unknown> | undefined;
  if (actions && !Object.isFrozen(actions) && !("commandsHere" in actions)) actions.commandsHere = async () => [];
  const placement = out.placement as Record<string, unknown> | undefined;
  if (placement && typeof placement.containerOf === "function" && typeof placement.contents === "function" && !("snapshot" in placement)) {
    placement.snapshot = async ({ orgId, refs }: { orgId: string; refs: Array<{ kind: string; id: string }> }) => {
      const containerOf = placement.containerOf as (args: unknown) => Promise<{ kind: string; id: string } | null>;
      const contents = placement.contents as (args: unknown) => Promise<Array<{ kind: string; id: string; slot?: string | null; position?: unknown }>>;
      const rows: unknown[] = [];
      for (const ref of refs) {
        const container = await containerOf({ orgId, containee: ref });
        if (container) {
          const placed = (await contents({ orgId, container })).find((r) => r.kind === ref.kind && r.id === ref.id);
          rows.push({ containee: ref, container, slot: placed?.slot ?? null, position: placed?.position });
        }
        for (const r of await contents({ orgId, container: ref })) rows.push({ containee: { kind: r.kind, id: r.id }, container: ref, slot: r.slot ?? null, position: r.position });
      }
      return rows;
    };
  }
  const deleted = out.deletedRecords as Record<string, unknown> | undefined;
  if (deleted && typeof deleted.get === "function" && !("retainedIds" in deleted)) {
    deleted.retainedIds = async (orgId: string, kind: string, ids: readonly string[]) => {
      const get = deleted.get as (orgId: string, kind: string, id: string) => Promise<unknown>;
      const rows = await Promise.all(ids.map(async (id) => (await get(orgId, kind, id)) ? id : null));
      return rows.filter((id): id is string => id !== null);
    };
  }
  // A test that stands in log gets the change-with-its-line from it: a route
  // that moved onto activity.transaction (#9035) logs through the test's own
  // log, after the change, as the kernel does once it commits. A fake
  // database with no transactions runs the change on itself.
  const activity = out.activity as Record<string, unknown> | undefined;
  if (activity && !("transaction" in activity)) {
    activity.transaction = async (_orgId: string, db: { transaction?: () => { execute: (fn: (trx: unknown) => Promise<unknown>) => Promise<unknown> } }, work: (trx: unknown, log: (p: unknown) => Promise<void>) => Promise<unknown>) => {
      const later: unknown[] = [];
      const run = (trx: unknown) => work(trx, async (p) => void later.push(p));
      const result = typeof db?.transaction === "function" ? await db.transaction().execute(run) : await run(db);
      if (typeof activity.log === "function") for (const p of later) await (activity.log as (p: unknown) => Promise<void>)(p);
      return result;
    };
  }
  // A namespace the test did not give stays absent: code asks
  // platform().orgs?.get(...) to mean "no workspace zone here", and an empty
  // namespace would answer that with a throw.
  for (const name of PLATFORM_NAMESPACES) {
    const own = out[name];
    if (own && typeof own === "object" && !Object.isFrozen(own)) out[name] = withRegistrars(own as Record<string, unknown>);
  }
  return parts as T & Platform;
}

let inUse: Record<string, unknown> | null = null;

/** Make this double the one code reads through platform(), as often as a test
 *  likes. setPlatform refuses a second call, which is right at boot and turns
 *  every case after the first red in a file whose cases each bring their own. */
export function usePlatformDouble<T extends object>(parts: T): T & Platform {
  const next = platformDouble(parts);
  const first = inUse === null;
  inUse = next as Record<string, unknown>;
  if (first) setPlatform(new Proxy({}, { get: (_t, key) => inUse![key as string] }) as Platform);
  return next;
}
