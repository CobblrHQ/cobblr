import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { BACKUP_TABLES } from "../src/platform/workspace-shared-tables.js";

type Row = Record<string, unknown>;
type Database = Kysely<unknown>;
interface Column {
  table_name: string;
  column_name: string;
  udt_name: string;
  data_type: string;
  column_default: string | null;
  is_generated: string;
  is_nullable: string;
  character_maximum_length: number | null;
}
interface ForeignKey { table_name: string; column_name: string; target_table: string; target_column: string }
interface Check { table_name: string; expression: string; columns: string[] }

const PART = "33333333-3333-4333-8333-333333333333";

// Roots cannot have a parent without a cycle. Deleted files must stay deleted;
// a live byte fixture is made through the upload door rather than inventing a path.
interface Hint {
  why: string;
  values: Row;
  later?: Record<string, string>;
  /** Rows of another table that only go in with this one, in the same transaction, once `needs` is filled. */
  together?: { table: string; needs: string; rows: (row: Row, need: Row) => Row[] };
  /** Rows this one leans on that no foreign key describes, made just before it. Answers the values that point at them. */
  leansOn?: { tables: string[]; make: (db: Database, seeded: Map<string, Row[]>) => Promise<Row> };
}

async function put(db: Database, table: string, row: Row): Promise<void> {
  await sql`insert into ${sql.table(table)} (${sql.join(Object.keys(row).map((name: string) => sql.ref(name)))}) values (${sql.join(Object.values(row).map((v: unknown) => sql`${v}`))})`.execute(db);
}
const balanced = (entry: Row, account: Row): Row[] => [
  { id: randomUUID(), entry_id: entry.id, position: 1, account_id: account.id, debit: 7, credit: 0, home_debit: 7, home_credit: 0, memo: "roundtrip" },
  { id: randomUUID(), entry_id: entry.id, position: 2, account_id: account.id, debit: 0, credit: 7, home_debit: 0, home_credit: 7, memo: "roundtrip" },
];
/** An invoice and the payment that settles it, each with its own entry. */
async function owedAndPaid(db: Database, seeded: Map<string, Row[]>): Promise<Row> {
  const ids: string[] = [];
  for (const kind of ["invoice", "payment"]) await db.transaction().execute(async (trx: Database) => {
    const entry = { id: randomUUID(), number: Math.floor(Math.random() * 1e9) + 1000, entry_date: "2023-02-03", currency: "USD", home_currency: "USD", line_count: 2 };
    await put(trx, "accounting_entries", entry);
    for (const line of balanced(entry, seeded.get("accounting_accounts")![0]!)) await put(trx, "accounting_lines", line);
    const id = randomUUID();
    await put(trx, "accounting_items", { id, side: "receivable", kind, party_key: "roundtrip", party_name: "roundtrip", item_date: "2023-02-03", currency: "USD", subtotal: 7, total: 7, home_total: 7, entry_id: entry.id });
    ids.push(id);
  });
  return { owed_id: ids[0], settles_id: ids[1] };
}
const HINTS: Record<string, Hint> = {
  // A delivery still owed comes back held for a person, so the fixture holds one already in that state.
  wire_event_receipts: { why: "a restore holds every unfinished delivery for a person's decision", values: { status: "may_have_run", next_attempt_at: null, bindings: [], error: "Restored delivery: check what happened, then Retry or Dismiss." }, later: { root_id: "wire_event_receipts" } },
  activity_log: { why: "a token never travels, so the line about what it did arrives without one", values: { api_token_id: null } },
  digifab_production_runs: { why: "a run and its laser plan name each other, so the run's plan is set once both are there", values: { laser_plan_id: null }, later: { laser_plan_id: "digifab_laser_plans" } },
  digifab_arm_runs: { why: "one approval starts one run, so there is one row, and only an ended run has an outcome", values: { status: "ended", outcome: "completed" } },
  module_field_defs: { why: "bundle installation ids belong to the source; a custom field has no source module", values: { bundle_id: null, source_module: null } },
  native_field_overrides: { why: "bundle installation ids belong to the source", values: { bundle_id: null } },
  inventory_stock: { why: "shape is generated from config; a roll exercises its measured unit", values: { config: { shape: "roll", unit: "m", low_threshold: 7 } } },
  builds_work_centre_rates: { why: "dated hourly money and its history must survive a restore", values: { work_centre: "booth", effective_on: "2024-01-01", labour_rate: 60, machine_rate: 30, setup_rate: 45 } },
  builds_operations: { why: "a job's released rate stays its rate after restore", values: { cost_rate: { id: "44444444-4444-4444-8444-444444444444", work_centre: "booth", effective_on: "2024-01-01", labour_rate: 60, machine_rate: 30, setup_rate: 45 } } },
  builds_planned: { why: "the costing day and outside work are saved money on the floor job", values: { cost_on: "2024-01-01", outside_cost: 15 } },
  builds_item_revisions: { why: "a recipe's part is the part its revision is of, and only a draft's recipe takes lines", values: { part_id: PART, status: "draft" } },
  builds_builds: { why: "a recipe makes the part its revision is of", values: { output_part_id: PART } },
  accounting_event_inbox: {
    why: "a refused posting must still retry after restore",
    values: { event: "purchases.order_item.unreceived", payload: { orgId: "fixture", orderItemId: "33333333-3333-4333-8333-333333333333" }, last_error: "The period is closed." },
  },
  accounting_receipts: { why: "an unposted arrival explains why its bill decides the cost", values: { posting_note: "The period is closed. The bill will decide the cost." } },
  sales_returns: { why: "the original invoice line chosen by a person survives restore", values: { invoice_line_index: 0 } },
  builds_runs: { why: "a run already finished is nothing a timer still has to finish, so it holds still while two snapshots are compared", values: { status: "done" } },
  accounting_entries: {
    why: "an entry is taken only with the lines that balance it, on a day no closed period covers",
    values: { line_count: 2, entry_date: "2023-02-03" },
    together: {
      table: "accounting_lines", needs: "accounting_accounts",
      rows: balanced,
    },
  },
  customer_material_lines: {
    why: "what became of a customer's parts can never add up to more than came",
    values: { qty_received: 100, qty_processed: 7, qty_scrapped: 6, qty_short: 5, qty_returned: 4, qty_returned_unprocessed: 3, qty_consumed: 2 },
  },
  accounting_applications: {
    why: "a payment is applied only to something the same party owes, and never past either amount",
    values: { amount: 7, home_owed: 7, home_settles: 7 },
    leansOn: { tables: ["accounting_entries", "accounting_lines", "accounting_items"], make: owedAndPaid },
  },
  core_locations_locations: { why: "a location tree needs a root", values: { parent_id: null } },
  core_files_folders: { why: "a folder tree needs a root", values: { parent_id: null } },
  core_files_files: { why: "the upload door owns bytes and derived columns", values: { deleted_at: null, same_as: null } },
};

/** Rows of a table that names its workspace only through its event. */
export const EVENT_CHILDREN = BACKUP_TABLES.filter(([, policy]) => "eventChild" in policy && policy.eventChild).map(([table]) => table);
export const rowsInWorkspace = (table: string, workspace: string) => EVENT_CHILDREN.includes(table)
  ? sql`where event_id in (select id from wire_event_receipts where org_id = ${workspace})`
  : sql`where org_id = ${workspace}`;

export async function snapshot(db: Database, tables: string[], workspace?: string): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>();
  for (const table of tables) {
    // In one fixed order: without it the database may answer the same rows in another order the second time.
    out.set(table, (await sql<Row>`select * from ${sql.table(table)} ${workspace ? rowsInWorkspace(table, workspace) : sql``} order by ${sql.table(table)}::text`.execute(db)).rows);
  }
  return out;
}

export async function fill(db: Database, workspace: string, userId: string, witnessChecks: Array<() => Promise<void>>, tables?: string[]): Promise<Map<string, Row[]>> {
  const columns = (await sql<Column>`select c.table_name, c.column_name, c.udt_name, c.data_type,
    c.column_default, c.is_generated, c.is_nullable, c.character_maximum_length from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.table_name <> 'migrations'
    order by c.table_name, c.ordinal_position`.execute(db)).rows;
  // A column's own rule before one it shares: a value is read from the first rule that names the column, and
  // "ended" from (status = 'ended') = (outcome is not null) is no outcome. Unordered, the catalog decided.
  const checks = (await sql<Check>`select r.relname as table_name, pg_get_expr(c.conbin, c.conrelid) as expression,
    array(select a.attname::text from unnest(c.conkey) k join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k order by k) as columns
    from pg_constraint c join pg_class r on r.oid = c.conrelid join pg_namespace n on n.oid = r.relnamespace
    where n.nspname = 'public' and c.contype = 'c'
    order by r.relname, cardinality(c.conkey), c.conname`.execute(db)).rows;
  // The database works these out from the row itself, so a rule on one is met by the columns it is made of.
  const generated = new Set(columns.filter((c: Column) => c.is_generated === "ALWAYS").map((c: Column) => `${c.table_name}.${c.column_name}`));
  const keys = (await sql<ForeignKey>`select r.relname as table_name, a.attname as column_name,
    f.relname as target_table, b.attname as target_column from pg_constraint c
    join pg_class r on r.oid = c.conrelid join pg_namespace n on n.oid = r.relnamespace
    join pg_class f on f.oid = c.confrelid
    cross join lateral unnest(c.conkey, c.confkey) k(src, dst)
    join pg_attribute a on a.attrelid = r.oid and a.attnum = k.src
    join pg_attribute b on b.attrelid = f.oid and b.attnum = k.dst
    where n.nspname = 'public' and c.contype = 'f'`.execute(db)).rows;
  const enums = (await sql<{ typname: string; enumlabel: string }>`select t.typname, e.enumlabel from pg_enum e
    join pg_type t on t.oid = e.enumtypid order by e.enumsortorder`.execute(db)).rows;
  const alone = new Set((await sql<{ c: string }>`select r.relname || '.' || a.attname as c from pg_index i
    join pg_class r on r.oid = i.indrelid join pg_attribute a on a.attrelid = r.oid and a.attnum = i.indkey[0]
    where i.indisunique and i.indnkeyatts = 1`.execute(db)).rows.map((x: { c: string }) => x.c));
  // A located table's trigger refuses a place that is not there, without a
  // declared foreign key. Asked of the database, so a new one needs no hint.
  const located = new Set((await sql<{ t: string }>`select distinct r.relname as t from pg_trigger g
    join pg_class r on r.oid = g.tgrelid join pg_proc p on p.oid = g.tgfoid
    where p.prosrc like '%there is no place with id%' and not g.tgisinternal`.execute(db)).rows.map((r: { t: string }) => r.t));
  const pending = new Set(tables ?? [...new Set(columns.map((c: Column) => c.table_name))]);
  const errors = new Map<string, string>();
  const seeded = new Map<string, Row[]>();
  while (pending.size) {
    let progress = false;
    for (const table of pending) {
      const cols = columns.filter((c: Column) => c.table_name === table && c.is_generated !== "ALWAYS");
      const foreign = [
        ...keys.filter((k: ForeignKey) => k.table_name === table),
        ...(located.has(table) ? [{ table_name: table, column_name: "location_id", target_table: "core_locations_locations", target_column: "id" }] : []),
      ];
      if (errors.has(table)) continue;
      const together = HINTS[table]?.together;
      if (together && pending.has(together.needs)) continue;
      if (foreign.some((k: ForeignKey) => k.target_table !== table && !HINTS[table]?.later?.[k.column_name] && pending.has(k.target_table))) continue;
      try {
        if (table === "core_files_files") {
          const file = (await snapshot(db, [table])).get(table)!;
          expect(file.length, "the byte fixture was uploaded").toBeGreaterThan(0);
          seeded.set(table, file);
          pending.delete(table);
          progress = true;
          continue;
        }
        // Derived: its own trigger writes it from the records, and a restore rebuilds it the same way.
        if (table.endsWith("_searchtext")) {
          const derived = (await snapshot(db, [table])).get(table)!;
          expect(derived.length, `${table}: its trigger wrote a row`).toBeGreaterThan(0);
          seeded.set(table, derived);
          pending.delete(table);
          progress = true;
          continue;
        }
        const existing = (await sql<Row>`select * from ${sql.table(table)} ${tables ? rowsInWorkspace(table, workspace) : sql``} limit 1`.execute(db)).rows[0];
        const row: Row = {};
        const choices = new Map<string, unknown[]>();
        for (const c of cols) {
          const name = c.column_name;
          const localChecks = checks.filter((check: Check) => check.table_name === table && check.columns.includes(name));
          const labels = enums.filter((e: { typname: string; enumlabel: string }) => e.typname === c.udt_name).map((e: { typname: string; enumlabel: string }) => e.enumlabel);
          const literals = localChecks.flatMap((check: Check) => [...check.expression.matchAll(/'((?:[^']|'')*)'/g)].map((m: RegExpMatchArray) => m[1]!.replaceAll("''", "'")));
          let value: unknown;
          if (name === "org_id") value = workspace;
          else if (["user_id", "owner_user_id", "created_by", "updated_by", "added_by", "owner_id"].includes(name) && c.udt_name === "uuid") value = userId;
          else if (c.udt_name === "uuid") value = randomUUID();
          else if (c.data_type === "boolean") value = !c.column_default?.includes("true");
          else if (["int2", "int4", "int8", "numeric", "float4", "float8"].includes(c.udt_name)) value = 7;
          else if (["json", "jsonb"].includes(c.udt_name) && localChecks.some((check: Check) => check.expression.includes(`jsonb_typeof(${name}) = 'array'`))) value = ["roundtrip"];
          else if (["json", "jsonb"].includes(c.udt_name)) value = { roundtrip: "kept" };
          else if (c.data_type.includes("timestamp")) value = "2024-02-03T04:05:06.000Z";
          else if (c.data_type === "date") value = "2024-02-03";
          else if (c.data_type.includes("time")) value = "04:05:06";
          else if (c.data_type === "ARRAY") value = [c.udt_name === "_uuid" ? randomUUID() : /_(int|numeric|float)/.test(c.udt_name) ? 7 : "roundtrip"];
          else if (c.udt_name === "bytea") value = "\\x6261636b7570";
          else if (c.udt_name === "interval") value = "7 hours";
          // A calendar day kept as text, by the rule its column carries.
          else if (localChecks.some((check: Check) => check.expression.includes(String.raw`^\d{4}-\d{2}-\d{2}$`))) value = "2024-02-03";
          else value = `rt-${table}-${name}`.slice(0, c.character_maximum_length ?? 120);
          const hint = HINTS[table]?.values;
          if (hint && name in hint) value = hint[name];
          const fk = foreign.find((k: ForeignKey) => k.column_name === name);
          if (fk && name !== "org_id" && !["user_id", "owner_user_id", "created_by", "updated_by", "added_by", "owner_id"].includes(name) && !(hint && name in hint)) {
            const scoped = tables && columns.some((column: Column) => column.table_name === fk.target_table && column.column_name === "org_id");
            const parent = fk.target_table === table ? row : seeded.get(fk.target_table)?.[0] ?? (await sql<Row>`select * from ${sql.table(fk.target_table)} ${scoped ? sql`where org_id = ${workspace}` : sql``} limit 1`.execute(db)).rows[0];
            if (!parent) throw new Error(`${table}.${name}: no parent in ${fk.target_table}`);
            value = parent[fk.target_column];
          }
          const unconstrained = value;
          if (!fk && !(hint && name in hint) && literals.length && ["text", "varchar", "bpchar"].includes(c.udt_name)) value = literals.find((label: string) => !c.column_default?.includes(`'${label}'`)) ?? literals[0];
          if (labels.length) value = labels.find((label: string) => !c.column_default?.includes(`'${label}'`)) ?? labels[0];
          if (c.column_default && !fk && name !== "org_id" && !(hint && name in hint)) {
            const defaultValue = (await sql<{ value: unknown }>`select ${sql.raw(c.column_default)} as value`.execute(db)).rows[0]?.value;
            if (c.column_default.includes("nextval(")) value = defaultValue;
            else if (String(value) === String(defaultValue) && typeof value === "number") value += 1;
          }
          row[name] = value;
          choices.set(name, [...new Set([value, unconstrained, ...labels, ...literals, ...(c.data_type === "boolean" ? [true, false] : []), ...(["text", "varchar"].includes(c.udt_name) ? ["example"] : []), ...(["int2", "int4", "int8", "numeric"].includes(c.udt_name) ? [2, 1, 0] : []), ...(c.is_nullable === "YES" ? [null] : [])])]);
        }
        async function satisfy(input: Row, locked?: string): Promise<Row> {
          const satisfied: Check[] = [];
          for (const check of checks.filter((c: Check) => c.table_name === table && !c.columns.some((name: string) => generated.has(`${table}.${name}`)))) {
            function* candidates(names: string[], candidate: Row): Generator<Row> {
              const [name, ...rest] = names;
              if (!name) { yield candidate; return; }
              for (const value of (locked === name ? [input[name]] : choices.get(name) ?? [])) yield* candidates(rest, { ...candidate, [name]: value });
            }
            let accepted: Row | undefined;
            let attempts = 0;
            for (const candidate of candidates(check.columns, input)) {
              if (++attempts > 4096) break;
              try {
                const result = await sql<{ ok: boolean }>`select (${sql.raw([...satisfied, check].map((c: Check) => `(${c.expression}) is not false`).join(" and "))}) as ok
                  from jsonb_populate_record(null::${sql.table(table)}, ${JSON.stringify(candidate)}::jsonb)`.execute(db);
                if (result.rows[0]?.ok) { accepted = candidate; break; }
              } catch { /* A literal for another column may not cast to this one's type. */ }
            }
            if (!accepted) throw new Error(`${table}: cannot satisfy ${check.expression}; add a reasoned hint`);
            Object.assign(input, accepted);
            satisfied.push(check);
          }
          return input;
        }
        const original = { ...row };
        await satisfy(row);
        const variants: Row[] = [row];
        for (const name of Object.keys(row)) {
          if (row[name] !== null || original[name] === null || name in (HINTS[table]?.values ?? {})) continue;
          const variant = { ...original };
          for (const column of cols) {
            if (column.column_name === "id" && column.udt_name === "uuid") variant.id = randomUUID();
            else if (alone.has(`${table}.${column.column_name}`) && column.udt_name === "text" && String(original[column.column_name]).startsWith("rt-")) variant[column.column_name] = `${original[column.column_name]}-${name}`;
            else if (column.column_default?.includes("nextval(")) variant[column.column_name] = (await sql<{ value: unknown }>`select ${sql.raw(column.column_default)} as value`.execute(db)).rows[0]?.value;
          }
          variants.push(await satisfy(variant, name));
        }
        if (HINTS[table]?.values.parent_id === null && typeof row.id === "string") {
          variants.push({ ...row, id: randomUUID(), parent_id: row.id, name: `${String(row.name).slice(0, 100)} child` });
        }
        const leansOn = HINTS[table]?.leansOn;
        for (const populated of variants) {
          if (leansOn) Object.assign(populated, await leansOn.make(db, seeded));
          const names = Object.keys(populated);
          const values = names.map((name: string) => {
            const c = cols.find((col: Column) => col.column_name === name)!;
            return ["json", "jsonb"].includes(c.udt_name) ? sql`${JSON.stringify(populated[name])}::jsonb` : sql`${populated[name]}`;
          });
          // Singleton configuration rows already exist. Update their values rather than proving an empty insert.
          if (existing && (existing.id === true || existing.id === 1)) {
            populated.id = existing.id;
            const assignments = names.filter((name: string) => name !== "id").map((name: string) => sql`${sql.ref(name)} = ${values[names.indexOf(name)]!}`);
            await sql`update ${sql.table(table)} set ${sql.join(assignments)} where id = ${existing.id}`.execute(db);
          } else {
            const insert = sql`insert into ${sql.table(table)} (${sql.join(names.map((name: string) => sql.ref(name)))}) overriding system value values (${sql.join(values)})`;
            if (!together) await insert.execute(db);
            else await db.transaction().execute(async (trx: Database) => {
              await insert.execute(trx);
              for (const line of together.rows(populated, seeded.get(together.needs)![0]!)) await put(trx, together.table, line);
            });
          }
        }
        for (const written of [table, ...(together ? [together.table] : []), ...(leansOn?.tables ?? [])]) {
          seeded.set(written, (await snapshot(db, [written], tables ? workspace : undefined)).get(written)!);
          pending.delete(written);
        }
        errors.delete(table);
        progress = true;
      } catch (error) { errors.set(table, String(error)); }
    }
    if (!progress) throw new Error(`Unfilled backup tables:\n${[...pending].map((table: string) => `${table}: ${errors.get(table) ?? "foreign-key cycle; add a reasoned hint"}`).join("\n")}`);
  }
  for (const [table, { later }] of Object.entries(HINTS)) {
    if (!later || !seeded.has(table)) continue;
    for (const [column, parent] of Object.entries(later)) await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${seeded.get(parent)![0]!.id} ${tables ? rowsInWorkspace(table, workspace) : sql``}`.execute(db);
    seeded.set(table, (await snapshot(db, [table], tables ? workspace : undefined)).get(table)!);
  }
  witnessChecks.push(async (): Promise<void> => {
    const flat: string[] = [];
    for (const table of seeded.keys()) {
      const cols = columns.filter((c: Column) => c.table_name === table && c.is_generated !== "ALWAYS");
      const witnesses = cols.map((c: Column) => {
        const baseline = c.column_default ? sql.raw(c.column_default) : sql`null`;
        return sql`bool_or(${sql.ref(c.column_name)} is distinct from ${baseline}) as ${sql.ref(c.column_name)}`;
      });
      const coverage = (await sql<Record<string, boolean>>`select ${sql.join(witnesses)} from ${sql.table(table)} ${tables ? rowsInWorkspace(table, workspace) : sql``}`.execute(db)).rows[0]!;
      for (const c of cols) {
        const hinted = HINTS[table]?.values;
        if (hinted && c.column_name in hinted && c.column_name !== "parent_id" && !HINTS[table]?.later?.[c.column_name]) continue;
        // A singleton's key has exactly one legal value; changing it would make an invalid workspace.
        const singleton = c.column_name === "id" && checks.some((check: Check) => check.table_name === table && /^(?:\(id = (?:1|true)\)|id)$/.test(check.expression));
        if (singleton) continue;
        if (!coverage[c.column_name]) flat.push(`${table}.${c.column_name}`);
      }
    }
    expect(flat, "each needs a non-default witness or a reasoned constraint hint").toEqual([]);
  });
  return seeded;
}

