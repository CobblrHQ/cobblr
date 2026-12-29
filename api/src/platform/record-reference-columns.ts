/** Column names are shared by the move guard and the take-back guard. */
export const RECORD_KIND_COLUMN = /^(?:record_kind|entity_kind|entity_type|target_kind|target_entity_type|source_kind|source_type|consumed_by_entity_type)$/;

/** Collect DDL across migrations, including columns added after creation. */
export function recordReferenceColumns(sql: string): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const text = sql.replace(/--.*$/gm, "");
  const add = (table: string, column: string): void => {
    const columns = tables.get(table) ?? new Set<string>();
    columns.add(column);
    tables.set(table, columns);
  };
  for (const m of text.matchAll(/create table(?: if not exists)?\s+(\w+)\s*\(([\s\S]*?)\n\);/gi)) {
    for (const c of m[2]!.matchAll(/^\s*(\w+)\s+(?:text|uuid|int\w*|boolean|numeric|timestamptz|date|jsonb|bigint|smallint|real)\b/gmi)) add(m[1]!, c[1]!);
  }
  for (const m of text.matchAll(/alter table(?: if exists)?(?: only)?\s+(\w+)\s+([^;]*);/gi)) {
    for (const c of m[2]!.matchAll(/\badd(?: column)?(?: if not exists)?\s+(\w+)\b/gi)) add(m[1]!, c[1]!);
  }
  return tables;
}
