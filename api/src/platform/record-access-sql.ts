// The row policies behind per-record access.
//
// Every read a workspace answers, whichever module wrote the query, reaches
// the workspace's own database through one pool. So a restricted record is
// withheld THERE, by Postgres row security, and not in the routes: a list, a
// count, a search and a report all lose the row in the same place, and a
// module written next year is covered without knowing this exists.
//
// `cobblr.reader` on the connection says who is asking. Unset is the api
// itself (a migration, a sweep, a backup), which sees everything.
import type { Pool } from "pg";

export const READER_SETTING = "cobblr.reader";
/** Someone who does not belong to the workspace: a public link, a feed, a guest. */
export const OUTSIDE = "x:outside";
/** An assistant asking for someone, or a model outside this server. */
export const ASSISTANT = "x:ai";
export const EXTERNAL_AI = "x:external-ai";
export const OWNER = "r:owner";

const POLICY = "cobblr_record_access";
const FN = "cobblr_hidden_records";

interface Column {
  table: string;
  column: string;
  type: string;
}
interface Owned {
  table: string;
  column: string;
  parent: string;
  parent_column: string;
  cascade?: boolean;
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const HIDDEN = `(select ${FN}(current_setting('${READER_SETTING}', true)))`;

const audienceDenies = (record: string, reader = "who", owner = `'${OWNER}' = any(${reader})`): string =>
  `((not (${owner}) and not (r.audience && ${reader})) or
    ('${EXTERNAL_AI}' = any(${reader}) and not exists (
      select 1 from core_record_access_marks permission
      join core_record_access_labels permission_label on permission_label.id = permission.label_id
      where permission.record_id = ${record} and permission_label.allow_ai)))`;

/** Rows that say what a record holds or where it is, under another column
 *  name. They go with the record; every other paired id is a reference. */
const ABOUT: Readonly<Record<string, string>> = {
  core_ai_calls: "source_id",
  core_discussion_mentions: "target_id",
  core_placement_placements: "containee_id",
  digifab_makes: "source_id",
};

/** source_module/source_type/source_id is the platform's sidecar parent
 * protocol (discussion, tags and attachments). Other paired ids are references. */
function ownColumns(cols: readonly Column[]): Column[] {
  const names = new Set(cols.map((c) => c.column));
  return cols.filter((c) => (c.type === "uuid" || c.type === "text") &&
    (c.column === "id" || c.column === "entity_id" || c.column === "record_id" || ABOUT[c.table] === c.column ||
      (c.column === "source_id" && names.has("source_module") && names.has("source_type"))));
}

/** Explicit rules, labels and list names, read outside the caller's policies. */
export function hiddenRecordsFunction(tables: ReadonlySet<string>, _columns: readonly Column[] = [], lists = true): string {
  return `
create or replace function ${FN}(reader text) returns setof text
language plpgsql stable security definer
set search_path = public, pg_temp
as $fn$
declare
  asking text := current_setting('${READER_SETTING}', true);
  who text[] := string_to_array(reader, ',');
  owner boolean := '${OWNER}' = any(who);
begin
  perform set_config('${READER_SETTING}', '', true);
  return query
  with restricted as (
    select r.record_id from core_record_access_rules r
     where ${audienceDenies("r.record_id", "who", "owner")}
    ${lists ? `union select r.subject_instance from core_record_access_rules r
      where r.subject_instance is not null and ${audienceDenies("r.record_id", "who", "owner")}` : ""}
    union
    select m.record_id from core_record_access_marks m
      join core_record_access_labels l on l.id = m.label_id
     where (l.audience is not null and not owner and not (l.audience && who))
        or ('${OUTSIDE}' = any(who) and not l.allow_public)
        or ('${ASSISTANT}' = any(who) and not l.allow_ai)
  )
  select record_id from restricted ${tables.has("core_files_attachments") ? (lists
    ? "union select a.file_id::text from core_files_attachments a group by a.file_id having bool_and(a.source_id::text in (select record_id from restricted))"
    : "union select a.file_id::text from core_files_attachments a join restricted h on h.record_id = a.source_id::text") : ""};
  perform set_config('${READER_SETTING}', coalesce(asking, ''), true);
end
$fn$`;
}

/** Primary-key Index Scan (or Bitmap Index Scan) on each candidate table;
 * never a scan of every member of a private list. Keep the id column bare. */
export function listMembershipQueries(columns: readonly Column[], candidate = "wanted", batch = false): string[] {
  return columns.filter((c) => c.column === "id" && (c.type === "uuid" || c.type === "text") &&
    columns.some((other) => other.table === c.table && other.column === "instance"))
    .map((c) => `select 1 from ${ident(c.table)} item join core_record_access_rules r
      on r.subject_instance = item.instance
      where item.id ${batch ? `= any(${c.type === "uuid" ? "uuid_ids" : "candidates"})` : `= ${c.type === "uuid" ? `(case when ${candidate} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then ${candidate}::uuid end)` : candidate}`}
      and left('${c.table.replace(/'/g, "''")}', length(r.subject_table_prefix)) = r.subject_table_prefix
      and ${audienceDenies("item.id::text")}`);
}

/** One set operation per answer; attachment sources join the same candidate set. */
export function hiddenCandidatesFunction(tables: ReadonlySet<string>, columns: readonly Column[], lists: boolean): string {
  const attachments = tables.has("core_files_attachments");
  const checks = lists ? listMembershipQueries(columns, "wanted", true)
    .map((query) => query.replace("select 1", "select item.id::text")) : [];
  return `create or replace function cobblr_hidden_candidates(reader text, ids text[]) returns setof text
    language plpgsql stable security definer set search_path = public, pg_temp as $fn$
    declare asking text := current_setting('${READER_SETTING}', true);
      who text[] := string_to_array(reader, ','); candidates text[] := ids;
      uuid_ids uuid[]; denied text[]; explicit_ids text[];
    begin
      perform set_config('${READER_SETTING}', '', true);
      ${attachments ? `select candidates || coalesce(array_agg(a.source_id::text), array[]::text[]) into candidates
        from core_files_attachments a where a.file_id = any(array(select id::uuid from unnest(ids) id
          where id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'));` : ""}
      candidates := array(select id from unnest(candidates) id where id is not null
        union select lower(id) from unnest(candidates) id where id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
      select array_agg(distinct id::uuid) into uuid_ids from unnest(candidates) id
        where id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
      select array_agg(h) into explicit_ids from ${FN}(reader) h;
      select array_agg(id) into denied from (
        select h as id from unnest(explicit_ids) h where h = any(candidates)
        ${checks.map((q) => `union ${q}`).join("\n")}
        ${lists ? `union select d.record_id from core_record_access_deleted_lists d
          join core_record_access_rules r on r.record_id = d.list_id
          where d.record_id = any(candidates) and ${audienceDenies("d.record_id")}` : ""}
      ) hidden;
      ${attachments ? `select coalesce(denied, array[]::text[]) || coalesce(array_agg(f.id), array[]::text[]) into denied
        from unnest(ids) f(id) where exists(select 1 from core_files_attachments a where a.file_id = (case when f.id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then f.id::uuid end))
        and not exists(select 1 from core_files_attachments a where a.file_id = (case when f.id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then f.id::uuid end)
          and not (a.source_id::text = any(coalesce(denied, array[]::text[]))));` : ""}
      return query select distinct id from unnest(ids) id where id = any(denied)
        or (id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' and lower(id) = any(denied));
      perform set_config('${READER_SETTING}', coalesce(asking, ''), true);
    end $fn$`;
}

/** The scalar compatibility entry point is not used by row policies. */
export function recordHiddenFunction(tables: ReadonlySet<string>, columns: readonly Column[], lists: boolean): string {
  return `${hiddenCandidatesFunction(tables, columns, lists)};
    create or replace function cobblr_record_hidden(reader text, wanted text, check_files boolean default true) returns boolean
    language sql stable security definer set search_path = public, pg_temp as $fn$
      select exists(select 1 from cobblr_hidden_candidates(reader, array[wanted]))
    $fn$`;
}

const canBeInAList = (columns: readonly Column[], table: string): boolean =>
  columns.some((c) => c.table === table && c.column === "id" && (c.type === "uuid" || c.type === "text")) &&
  columns.some((c) => c.table === table && c.column === "instance");
const memberFunction = (table: string): string => ident(`cobblr_in_hidden_list_${table}`.slice(0, 63));

/** Reads as the api itself, so a policy never asks itself, and then puts the
 *  reader back. A failed statement undoes a local setting on its own. A
 *  function-level `set cobblr.reader` clause would do both, but only a
 *  superuser may create one, and a workspace's role is not. */
const ASKING = `asking text := current_setting('${READER_SETTING}', true);`;
const AS_THE_API = `perform set_config('${READER_SETTING}', '', true);`;
const AS_BEFORE = `perform set_config('${READER_SETTING}', coalesce(asking, ''), true);`;

/** No hidden-set evaluation here: the policy already checked rules and labels. */
export function membershipFunction(columns: readonly Column[]): string {
  const checks = listMembershipQueries(columns).map((q, i) => {
    const table = columns.filter((c) => c.column === "id" && (c.type === "uuid" || c.type === "text") &&
      columns.some((other) => other.table === c.table && other.column === "instance"))[i]!.table;
    return `case when (target_table is null or target_table = '${table.replace(/'/g, "''")}') and
      (target_table is not null or kind_prefixes is null or exists(select 1 from unnest(kind_prefixes) prefix
        where left('${table.replace(/'/g, "''")}', length(prefix)) = prefix)) then exists (${q}) else false end`;
  });
  // A column whose target table is declared asks that table alone: one short
  // prepared query, several times cheaper than the function that asks them all.
  const single = columns.filter((c) => canBeInAList(columns, c.table) && c.column === "id").map((c) => `
    create or replace function ${memberFunction(c.table)}(reader text, wanted ${c.type}) returns boolean
    language plpgsql stable security definer set search_path = public, pg_temp
    as $fn$
    declare ${ASKING} hidden boolean;
    begin
      ${AS_THE_API}
      hidden := exists (select 1 from ${ident(c.table)} item join core_record_access_rules r on r.subject_instance = item.instance
        where item.id = wanted and left('${c.table.replace(/'/g, "''")}', length(r.subject_table_prefix)) = r.subject_table_prefix
          and not ('${OWNER}' = any(string_to_array(reader, ','))) and not (r.audience && string_to_array(reader, ',')));
      ${AS_BEFORE}
      return hidden;
    end $fn$;`).join("\n");
  return `${single}
    create or replace function cobblr_denied_lists(reader text) returns boolean
    language plpgsql stable security definer set search_path = public, pg_temp
    as $fn$
    declare ${ASKING} denied boolean;
    begin
      ${AS_THE_API}
      denied := coalesce(not ('${OWNER}' = any(string_to_array(reader, ','))) and exists (
        select 1 from core_record_access_rules r where r.subject_instance is not null
          and not (r.audience && string_to_array(reader, ','))), false);
      ${AS_BEFORE}
      return denied;
    end $fn$;
    create or replace function cobblr_list_member_hidden(reader text, wanted text, target_table text default null, target_kind text default null) returns boolean
    language plpgsql stable security definer set search_path = public, pg_temp
    as $fn$
    declare ${ASKING} who text[] := string_to_array(reader, ','); kind_prefixes text[]; hidden boolean;
    begin
      ${AS_THE_API}
      if target_table is null and target_kind is not null then
        select array_agg(distinct r.subject_table_prefix) into kind_prefixes from core_record_access_rules r
          where r.subject_instance = split_part(target_kind, ':', 1)
            or left(r.subject_table_prefix, length(replace(split_part(target_kind, ':', 1), '-', '_'))) = replace(split_part(target_kind, ':', 1), '-', '_');
      end if;
      ${columns.some((c) => c.table === "core_files_files") ? `if target_table = 'core_files_files' then
        hidden := exists(select 1 from core_files_attachments a where a.file_id = (case when wanted ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then wanted::uuid end))
          and not exists(select 1 from core_files_attachments a where a.file_id = (case when wanted ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then wanted::uuid end)
            and not cobblr_list_member_hidden(reader, a.source_id::text, null, ${columns.some((c) => c.table === "core_files_attachments" && c.column === "source_module") && columns.some((c) => c.table === "core_files_attachments" && c.column === "source_type") ? "a.source_module || ':' || a.source_type" : "null"})
            and not exists(select 1 from core_record_access_rules r where r.record_id = a.source_id::text
              and not ('${OWNER}' = any(who)) and not (r.audience && who))
            and not exists(select 1 from core_record_access_marks m join core_record_access_labels l on l.id = m.label_id
              where m.record_id = a.source_id::text and ((l.audience is not null and not ('${OWNER}' = any(who)) and not (l.audience && who))
                or ('${OUTSIDE}' = any(who) and not l.allow_public) or ('${ASSISTANT}' = any(who) and not l.allow_ai))));
      else` : ""}
      hidden := ${checks.map((q) => `(${q})`).join(" or ") || "false"}
        or exists(select 1 from core_record_access_deleted_lists d join core_record_access_rules r on r.record_id = d.list_id
          where d.record_id = wanted and not ('${OWNER}' = any(who)) and not (r.audience && who));
      ${columns.some((c) => c.table === "core_files_files") ? "end if;" : ""}
      ${AS_BEFORE}
      return hidden;
    end $fn$`;
}

/** Identity, sidecar parents and cascading foreign keys determine ownership.
 * A paired reference keeps its row and amounts; the response removes its name. */
export function policiesFor(columns: readonly Column[], owned: readonly Owned[], lists = false): Array<{ table: string; using: string }> {
  const byTable = new Map<string, Column[]>();
  for (const c of columns) byTable.set(c.table, [...(byTable.get(c.table) ?? []), c]);
  const parentsOf = new Map<string, Owned[]>();
  for (const o of owned) if (o.cascade !== false && o.table !== o.parent) parentsOf.set(o.table, [...(parentsOf.get(o.table) ?? []), o]);

  // A policy that reads a table whose own policy reads this one is refused by
  // Postgres as infinite recursion, so an edge that would close a loop is
  // tested by id instead.
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (parentsOf.get(from) ?? []).some((o) => reaches(o.parent, to, seen));
  };

  const out: Array<{ table: string; using: string }> = [];
  for (const [table, cols] of byTable) {
    const names = new Set(cols.map((c) => c.column));
    const direct = ownColumns(cols);
    const tests = direct.map((c) => `(${ident(c.column)} is null or ${ident(c.column)}::text not in ${HIDDEN})`);
    if (lists && (direct.length || names.has("instance") || names.has("entity_kind"))) {
      const ids = direct.map((c) => `${ident(c.column)}::text`);
      for (const c of cols.filter((c) => c.column === "instance" || c.column === "entity_kind")) ids.push(`split_part(${ident(c.column)}::text, ':', 1)`);
      // One uncorrelated hidden subplan, shared by every pointing column.
      tests.splice(0, tests.length, `not exists (select 1 from unnest(array[${ids.join(", ")}]::text[]) candidate where not (candidate not in ${HIDDEN}))`);
      // The uncorrelated SELECT becomes an InitPlan. Owners and people on
      // every list never enter the per-row membership branch.
      const denied = `(select cobblr_denied_lists(current_setting('${READER_SETTING}', true)))`;
      const membership = direct.filter((c) => c.column !== "id" || !names.has("instance")).map((c) => {
        const fk = owned.find((o) => o.table === table && o.column === c.column && o.parent_column === "id");
        const stem = c.column.replace(/_id$/, "");
        const kindColumn = names.has(`${stem}_kind`) ? `${stem}_kind` : names.has(`${stem}_type`) ? `${stem}_type` : null;
        const kind = kindColumn ? (names.has(`${stem}_module`)
          ? `(${ident(`${stem}_module`)}::text || ':' || ${ident(kindColumn)}::text)` : `${ident(kindColumn)}::text`) : "null";
        const target = fk?.parent ?? (c.column === "id" ? table : null);
        if (target && target !== "core_files_files") {
          // Only a table that carries its list can hold a member of one.
          if (!canBeInAList(columns, target)) return null;
          const type = columns.find((x) => x.table === target && x.column === "id")!.type;
          return `(${ident(c.column)} is null or not ${memberFunction(target)}(current_setting('${READER_SETTING}', true), ${ident(c.column)}::${type}))`;
        }
        return `(${ident(c.column)} is null or not (select cobblr_list_member_hidden(current_setting('${READER_SETTING}', true), ${ident(c.column)}::text, ${target ? `'${target.replace(/'/g, "''")}'` : "null"}, ${kind})))`;
      }).filter((test): test is string => test !== null);
      if (membership.length) tests[0] = `(case when ${tests[0]} then (case when ${denied} then ${membership.join(" and ")} else true end) else false end)`;
    }
    for (const o of owned.filter((x) => x.cascade !== false && x.table === table)) {
      const col = `${ident(table)}.${ident(o.column)}`;
      if (lists && (o.parent === table || reaches(o.parent, table))) {
        const base = tests.findIndex((test) => test.includes("not exists (select 1 from unnest"));
        if (base >= 0) tests[base] = tests[base]!.replace("]::text[]", `, ${col}::text]::text[]`);
        else tests.push(`not exists (select 1 from unnest(array[${col}::text]) candidate where not (candidate not in ${HIDDEN}))`);
        continue;
      }
      tests.push(
        o.parent === table || reaches(o.parent, table)
          ? `(${col} is null or ${col}::text not in ${HIDDEN})`
          : `(${col} is null or exists (select 1 from ${ident(o.parent)} up where up.${ident(o.parent_column)} = ${col}))`,
      );
    }
    if (tests.length) out.push({ table, using: `coalesce(current_setting('${READER_SETTING}', true), '') = '' or (${[...new Set(tests)].join(" and ")})` });
  }
  return out;
}

type Queryable = Pick<Pool, "query">;

export const RECORD_DELETE_KEPT = "P0R01";
export const RECORD_DELETE_WORDS = "Something in it is kept to other people; an owner can help.";
const DELETE_GUARD = "cobblr_guard_record_delete";

/** FK cascades still fire BEFORE DELETE triggers, with each row locked.
 * Checking its own audience here also covers cascades several parents deep. */
export function deleteGuardFunction(): string {
  return `create or replace function ${DELETE_GUARD}() returns trigger
    language plpgsql set search_path = public, pg_temp as $fn$
    declare reader text := current_setting('${READER_SETTING}', true);
      candidate_ids text[]; image jsonb := to_jsonb(old);
    begin
      if coalesce(reader, '') = '' then return old; end if;
      select array_agg(image ->> column_name) into candidate_ids from unnest(tg_argv) column_name;
      if exists(select 1 from cobblr_hidden_candidates(reader, candidate_ids)) then
        raise exception using errcode = '${RECORD_DELETE_KEPT}', message = '${RECORD_DELETE_WORDS}';
      end if;
      return old;
    end $fn$`;
}

/** Put the policies on every table of this workspace. Safe to run again: a
 *  table a later migration added gets its policy, and one already right is
 *  left alone, so a settled workspace takes no lock. */
export async function installRecordPolicies(db: Queryable, lists = false): Promise<{ changed: string[] }> {
  const columns = (
    await db.query<Column>(
      `select c.relname as "table", a.attname as "column", t.typname as type
         from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
         join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
         join pg_type t on t.oid = a.atttypid
        where c.relkind in ('r', 'p') and not c.relispartition order by 1, 2`,
    )
  ).rows;
  const tables = new Set(columns.map((c) => c.table));
  if (!tables.has("core_record_access_rules")) return { changed: [] };
  const owned = (
    await db.query<Owned>(
      `select c.relname as "table", a.attname as "column", p.relname as parent, pa.attname as parent_column, (k.confdeltype = 'c') as cascade
         from pg_constraint k
         join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid
         join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
         join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
        where k.contype = 'f' and array_length(k.conkey, 1) = 1
          and c.relnamespace = 'public'::regnamespace order by 1, 2`,
    )
  ).rows;
  await db.query(hiddenRecordsFunction(tables, columns, lists));
  await db.query(recordHiddenFunction(tables, columns, lists));
  if (lists) await db.query(membershipFunction(columns));
  await db.query(deleteGuardFunction());
  const guards = new Map((await db.query<{ table: string; note: string | null }>(
    `select c.relname as "table", obj_description(t.oid, 'pg_trigger') as note
       from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where t.tgname = '${DELETE_GUARD}' and c.relnamespace = 'public'::regnamespace`,
  )).rows.map((r) => [r.table, r.note]));
  const have = new Map(
    (
      await db.query<{ table: string; note: string | null; forced: boolean }>(
        `select c.relname as "table", obj_description(p.oid, 'pg_policy') as note, (c.relrowsecurity and c.relforcerowsecurity) as forced
           from pg_policy p join pg_class c on c.oid = p.polrelid where p.polname = '${POLICY}'`,
      )
    ).rows.map((r) => [r.table, r]),
  );
  const changed: string[] = [];
  const policies = policiesFor(columns, owned, lists);
  // A table classified as reference-only must lose its old ownership test too.
  for (const table of have.keys()) if (tables.has(table) && !policies.some((p) => p.table === table)) policies.push({ table, using: "true" });
  for (const { table, using } of policies) {
    const now = have.get(table);
    const own = ownColumns(columns.filter((c) => c.table === table)).map((c) => c.column);
    const candidates = [...new Set([...own,
      ...owned.filter((o) => o.table === table && o.cascade !== false).map((o) => o.column),
      ...columns.filter((c) => c.table === table && c.column === "instance").map((c) => c.column),
    ])];
    const signature = JSON.stringify(candidates);
    if (candidates.length && guards.get(table) !== signature) {
      await db.query(`create or replace trigger ${DELETE_GUARD} before delete on ${ident(table)}
        for each row execute function ${DELETE_GUARD}(${candidates.map((c) => `'${c.replace(/'/g, "''")}'`).join(", ")});
        comment on trigger ${DELETE_GUARD} on ${ident(table)} is '${signature.replace(/'/g, "''")}';`);
      changed.push(table);
    }
    // The policy's own text is kept as its comment: Postgres prints an
    // expression back rewritten, so it cannot be compared with what was sent.
    if (now?.forced && now.note === using) continue;
    const t = ident(table);
    // One statement string is one transaction: no moment without a policy.
    await db.query(
      `drop policy if exists ${POLICY} on ${t};
       create policy ${POLICY} on ${t} for all using (${using}) with check (true);
       comment on policy ${POLICY} on ${t} is '${using.replace(/'/g, "''")}';
       alter table ${t} enable row level security;
       alter table ${t} force row level security;`,
    );
    if (!changed.includes(table)) changed.push(table);
  }
  return { changed };
}
