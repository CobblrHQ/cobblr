// A small in-memory stand-in for the tenant database, for the bed-state tests. It models what the start gate depends on:
// transactions that interleave at every query (so two racing starts really overlap), row locks taken by `FOR UPDATE` and by an
// UPDATE, and an UPDATE that waits for the lock and then re-checks its WHERE against the latest row, as Postgres does.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;
const JSON_COLUMNS = new Set(["picture_urls", "detail"]);
const KEYS = ["connection_id", "remote_device_id"];

class Locks {
  private held = new Map<string, { owner: object; waiters: (() => void)[] }>();
  async take(key: string, owner: object): Promise<void> {
    for (;;) {
      const h = this.held.get(key);
      if (!h) { this.held.set(key, { owner, waiters: [] }); return; }
      if (h.owner === owner) return;
      await new Promise<void>((resolve) => h.waiters.push(resolve));
    }
  }
  releaseAll(owner: object): void {
    for (const [key, h] of [...this.held]) {
      if (h.owner !== owner) continue;
      this.held.delete(key);
      for (const w of h.waiters) w();
    }
  }
}

/** `sql.lit("x")` and a plain value both read as the value. */
const literal = (v: unknown): unknown => (v as { toOperationNode?: () => { parameters?: { value: unknown }[] } } | null)?.toOperationNode?.().parameters?.[0]?.value ?? v;

export interface BedTestDb { db: Kysely<DigifabDB>; tables: Record<string, Row[]> }

export function bedTestDb(seed: Record<string, Row[]> = {}): BedTestDb {
  const tables: Record<string, Row[]> = { digifab_bed_state: [], digifab_bed_history: [], digifab_device_attention: [], digifab_part_outcomes: [], digifab_observed_prints: [], digifab_jobs: [], digifab_device_settings: [], ...seed };
  const locks = new Locks();
  let n = 0;
  const parse = (r: Row): Row => { for (const k of Object.keys(r)) if (JSON_COLUMNS.has(k) && typeof r[k] === "string") r[k] = JSON.parse(r[k] as string); return r; };
  const lockKey = (table: string, filters: [string, string, unknown][]) => `${table}:${KEYS.map((k) => String(filters.find((f) => f[0] === k && f[1] === "=")?.[2] ?? "")).join("/")}`;
  const tick = () => Promise.resolve().then(() => Promise.resolve());

  function builder(table: string, op: "select" | "insert" | "update" | "delete", owner: object) {
    const filters: [string, string, unknown][] = [];
    let values: Row | Row[] = {}; let setv: Row = {}; let locking = false; let conflict: { cols: string[]; update: Row | null; only?: (existing: Row) => boolean } | null = null; let order: [string, string] | null = null; let max = Infinity; let returning = false;
    const test: Filter = (r) => filters.every(([k, o, v]) => {
      const x = r[k];
      if (o === "=") return x === v || (x instanceof Date && v instanceof Date && x.getTime() === v.getTime());
      if (o === "in") return (v as unknown[]).includes(x);
      if (o === "not in") return !(v as unknown[]).includes(x);
      if (o === "is") return v === null ? x == null : x === v;
      if (o === "is not") return v === null ? x != null : x !== v;
      if (o === ">") return (x as Date) > (v as Date);
      if (o === "<") return (x as Date) < (v as Date);
      throw new Error(`bed-test-db: operator ${o}`);
    });
    const q: Record<string, unknown> = {};
    const chain = (name: string, fn: (...a: never[]) => void) => { q[name] = (...a: never[]) => { fn(...a); return q; }; };
    chain("select", () => {}); chain("selectAll", () => {});
    chain("where", ((k: string, o: string, v: unknown) => { filters.push([k, o, v]); }) as never);
    chain("forUpdate", () => { locking = true; });
    chain("limit", ((m: number) => { max = m; }) as never);
    chain("orderBy", ((c: string, d: string) => { order = [c, d]; }) as never);
    chain("values", ((v: Row | Row[]) => { values = v; }) as never);
    chain("set", ((v: Row) => { setv = v; }) as never);
    chain("returning", () => { returning = true; });
    chain("onConflict", ((cb: (oc: unknown) => unknown) => {
      const oc = { columns: (cols: string[]) => { const index: Filter[] = []; const target = { where: (c: string, o: string, v: unknown) => { index.push((r) => o === "is" ? r[c] == null : r[c] === literal(v)); return target; }, doNothing: () => { conflict = { cols, update: null, only: (r) => index.every((p) => p(r)) }; }, doUpdateSet: (u: Row) => { conflict = { cols, update: u }; return { where: (c: string, _is: string, v: unknown) => { conflict!.only = (r) => r[c.split(".").pop()!] === v; } }; } }; return target; } };
      cb(oc);
    }) as never);
    async function run(): Promise<Row[]> {
      await tick();
      const rows = tables[table] ?? (tables[table] = []);
      if (op === "insert") {
        const out: Row[] = [];
        for (const v of Array.isArray(values) ? values : [values]) {
          const row = parse({ ...v });
          const clash = conflict && rows.find((r) => conflict!.cols.every((c) => r[c] === row[c]) && (conflict!.update !== null || (conflict!.only?.(r) ?? true)));
          if (clash) { if (conflict!.update && (conflict!.only?.(clash) ?? true)) Object.assign(clash, parse({ ...conflict!.update })); continue; }
          if (table === "digifab_bed_state") { row.state ??= "clear"; row.picture_urls ??= []; row.state_since ??= new Date(); row.updated_at ??= new Date(); row.last_clear_at ??= null; row.sub_status ??= null; row.ended_how ??= null; row.confirmed_by ??= null; row.confirmed_by_user ??= null; row.confirmed_via ??= null; row.print_ref ??= null; row.print_kind ??= null; }
          if (table === "digifab_bed_history") { row.at ??= new Date(); row.id ??= `h${++n}`; row.detail ??= {}; }
          if (table === "digifab_device_attention") row.created_at ??= new Date();
          if (table === "digifab_part_outcomes") { row.id ??= `p${++n}`; row.recorded_at ??= new Date(n); row.picture_urls ??= []; row.part_name ??= null; row.whole_plate ??= false; row.job_id ??= null; row.observed_print_id ??= null; row.make_id ??= null; }
          if (table === "digifab_observed_prints") { row.id ??= `o${++n}`; row.created_at ??= new Date(); row.ended_at ??= null; }
          rows.push(row); out.push(row);
        }
        return out.map((r) => ({ ...r }));
      }
      if (locking || op === "update") {
        const key = lockKey(table, filters);
        if (owner !== root && (locking || key)) await locks.take(key, owner);
        await tick();
      }
      let found = rows.filter(test);
      if (op === "update") { for (const r of found) Object.assign(r, parse({ ...setv })); return found.map((r) => ({ ...r })); }
      if (op === "delete") { tables[table] = rows.filter((r) => !test(r)); return found; }
      if (order) { const [c, d] = order; found = [...found].sort((a, b) => ((a[c] as Date) > (b[c] as Date) ? 1 : -1) * (d === "desc" ? -1 : 1)); }
      return found.slice(0, max).map((r) => ({ ...r }));
    }
    q.execute = async () => { const r = await run(); return op === "update" || op === "delete" ? [{ numUpdatedRows: BigInt(r.length), numDeletedRows: BigInt(r.length) }] : r; };
    q.executeTakeFirst = async () => { const r = await run(); return op === "update" ? { numUpdatedRows: BigInt(r.length) } : op === "delete" ? { numDeletedRows: BigInt(r.length) } : (returning || op === "select" ? r[0] : r[0]); };
    q.executeTakeFirstOrThrow = async () => { const r = (await run())[0]; if (!r) throw new Error("bed-test-db: no row"); return r; };
    return q;
  }

  const root = {};
  const dbFor = (owner: object, isTransaction: boolean) => ({
    isTransaction,
    // The one raw statement modelled: a transaction's advisory lock.
    getExecutor: () => ({
      transformQuery: <T,>(node: T) => node,
      compileQuery: <T,>(node: T) => node,
      executeQuery: async (node: { sqlFragments: string[]; parameters: { value: unknown }[] }) => {
        if (!node.sqlFragments.join("").includes("pg_advisory_xact_lock")) throw new Error("bed-test-db: raw sql");
        await locks.take(`advisory:${String(node.parameters[0]?.value)}`, owner);
        return { rows: [] };
      },
    }),
    selectFrom: (t: string) => builder(t, "select", owner),
    insertInto: (t: string) => builder(t, "insert", owner),
    updateTable: (t: string) => builder(t, "update", owner),
    deleteFrom: (t: string) => builder(t, "delete", owner),
    transaction: () => ({ execute: async <T,>(work: (trx: unknown) => Promise<T>): Promise<T> => { const me = {}; try { return await work(dbFor(me, true)); } finally { locks.releaseAll(me); } } }),
  });
  return { db: dbFor(root, false) as unknown as Kysely<DigifabDB>, tables };
}
