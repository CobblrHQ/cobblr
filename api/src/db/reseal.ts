// Moving every sealed value of one database to the current key, while the api
// keeps running: each write is a compare-and-set on the value that was read, so
// a row changed underneath is left and picked up by the next pass.

import { isStoredSecret } from "@cobblr/platform-contract/secret-field";
import { isSealedText, SEALED_TEXT_SQL_PATTERN, type KeyRing } from "./sealing.js";

/** Columns holding sealed BYTES, which have no shape a scan could recognise. */
export const SEALED_BYTES_COLUMNS = [{ table: "vault_files", column: "ciphertext", keyIdColumn: "key_id" }] as const;

export interface ResealDb {
  query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[]; rowCount?: number | null }>;
}

/** current: sealed by the current key in the named format, nothing to do.
 *  older format: the current key, unnamed. previous N: a key that only opens.
 *  unreadable: no held key opens it. */
export type SealState = "current" | "current, older format" | "unreadable" | `previous ${number}`;

export interface ResealReport {
  /** "<table>.<column>" to how many values are in each state, as found. */
  found: Map<string, Map<SealState, number>>;
  rewritten: number;
  /** Rows somebody else changed between the read and the write. */
  moved: number;
}

export const emptyReport = (): ResealReport => ({ found: new Map(), rewritten: 0, moved: 0 });

function count(report: ResealReport, where: string, state: SealState): void {
  const states = report.found.get(where) ?? new Map<SealState, number>();
  states.set(state, (states.get(state) ?? 0) + 1);
  report.found.set(where, states);
}

function stateOf(ring: KeyRing, keyId: string | null): SealState {
  const label = keyId ? ring.labelOf(keyId) : null;
  if (!keyId || !label) return "unreadable";
  if (label !== "current") return label as `previous ${number}`;
  return keyId.length === 16 ? "current" : "current, older format";
}

/** Every sealed string in a value, resealed. Secret fields also get the id of
 *  the key that now seals them. The input is not changed. */
export function resealValue(value: unknown, ring: KeyRing, seen: (state: SealState) => void = () => {}): unknown {
  const text = (payload: string): string => {
    const state = stateOf(ring, ring.keyIdOf(payload));
    seen(state);
    if (state === "current" || state === "unreadable") return payload;
    const plain = ring.open(payload);
    const next = ring.seal(plain);
    if (ring.open(next) !== plain) throw new Error("A resealed value did not read back.");
    return next;
  };
  const visit = (v: unknown): unknown => {
    if (typeof v === "string") return isSealedText(v) ? text(v) : v;
    if (isStoredSecret(v)) {
      const ciphertext = text(v.ciphertext);
      const keyId = ring.keyIdOf(ciphertext);
      return keyId && ring.labelOf(keyId) === "current" ? { ...v, ciphertext, key_id: keyId } : v;
    }
    if (Array.isArray(v)) return v.map(visit);
    if (!v || typeof v !== "object" || v instanceof Date || v instanceof Uint8Array) return v;
    return Object.fromEntries(Object.entries(v).map(([key, child]) => [key, visit(child)]));
  };
  return visit(value);
}

const quoted = (name: string) => '"' + name.replaceAll('"', '""') + '"';

/** `ring` must write the named format. With `apply` false nothing is written. */
export async function resealDatabase(db: ResealDb, ring: KeyRing, apply: boolean, report = emptyReport()): Promise<ResealReport> {
  if (!ring.named) throw new Error("The reseal writes the named format.");
  const { rows: columns } = await db.query<{ table_name: string; column_name: string; data_type: string }>(
    `select c.table_name, c.column_name, c.data_type
       from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema = 'public' and c.data_type in ('text', 'character varying', 'jsonb', 'json')
      order by c.table_name, c.column_name`,
  );
  const bytes = new Set(SEALED_BYTES_COLUMNS.map((c) => `${c.table}.${c.column}`));
  for (const { table_name: table, column_name: column, data_type: type } of columns) {
    const where = `${table}.${column}`;
    if (bytes.has(where)) continue;
    const isJson = type === "jsonb" || type === "json";
    const col = quoted(column);
    const { rows } = await db.query<{ tid: string; raw: string }>(
      `select ctid::text as tid, ${col}::text as raw from ${quoted(table)} where ${col}::text ~ $1`,
      [SEALED_TEXT_SQL_PATTERN],
    );
    for (const row of rows) {
      // A text column that holds JSON text is read as JSON.
      const json = isJson || /^\s*[[{]/.test(row.raw) ? parsedOrNull(row.raw) : null;
      const before = json ?? row.raw;
      const after = resealValue(before, ring, (state) => count(report, where, state));
      if (!apply || JSON.stringify(after) === JSON.stringify(before)) continue;
      const next = json === null ? (after as string) : JSON.stringify(after);
      const written = await db.query(
        `update ${quoted(table)} set ${col} = $1${isJson ? `::${type}` : ""} where ctid = $2::tid and ${col}::text = $3`,
        [next, row.tid, row.raw],
      );
      if (written.rowCount) report.rewritten++;
      else report.moved++;
    }
  }
  for (const spec of SEALED_BYTES_COLUMNS) {
    if (!columns.some((c) => c.table_name === spec.table && c.column_name === spec.column)) continue;
    const where = `${spec.table}.${spec.column}`;
    const t = quoted(spec.table);
    const col = quoted(spec.column);
    const idCol = quoted(spec.keyIdColumn);
    const { rows } = await db.query<{ tid: string; key_id: string }>(`select ctid::text as tid, ${idCol} as key_id from ${t}`);
    // One document at a time: they are up to 25 MB each.
    for (const row of rows) {
      const state = stateOf(ring, row.key_id);
      count(report, where, state);
      if (state === "current" || state === "unreadable" || !apply) continue;
      const found = await db.query<{ data: string }>(`select ${col} as data from ${t} where ctid = $1::tid and ${idCol} = $2`, [row.tid, row.key_id]);
      const data = found.rows[0]?.data;
      if (data === undefined) {
        report.moved++;
        continue;
      }
      const plain = ring.openBytes(Buffer.from(data, "base64")); // b64-lenient-ok: what this server stored
      const next = ring.sealBytes(plain);
      if (!ring.openBytes(next).equals(plain)) throw new Error("A resealed document did not read back.");
      const written = await db.query(`update ${t} set ${col} = $1, ${idCol} = $2 where ctid = $3::tid and ${idCol} = $4`, [next.toString("base64"), ring.currentKeyId(), row.tid, row.key_id]);
      if (written.rowCount) report.rewritten++;
      else report.moved++;
    }
  }
  return report;
}

function parsedOrNull(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // pass-catch: a text value that only looks like JSON is resealed as text
    return null;
  }
}

/** Values that still need a previous key, or that nothing opens. */
export function needingAttention(report: ResealReport): number {
  let n = 0;
  for (const states of report.found.values()) for (const [state, c] of states) if (state !== "current" && state !== "current, older format") n += c;
  return n;
}
