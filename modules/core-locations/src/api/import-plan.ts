import { planProblem } from "@cobblr/platform-contract/plan-clearance";
import { countOf } from "@cobblr/platform-contract/plural";
import { canonicalJson } from "@cobblr/platform-contract/service-consent";
import { csvText } from "@cobblr/platform-contract/csv";
// The plan an import follows: which row creates, which updates, and under
// which parent, decided once and used by both the preview and the commit.
//
// The import used to decide twice. The preview marked a parent "resolved" if
// any row or place had that name; the commit then linked parents through a
// name -> id map where the second "Shelf 1" overwrote the first. A file with
// a Shelf 1 in the Attic and another in the Basement previewed as right and
// committed the Attic's shelf to the top level, with a Box A put in whichever
// shelf came last (#4115 audit). Now one planner answers both, and a name that
// names more than one place is refused with the path that would say which.
//
// A place can be written as its path, outermost first: "Attic › Shelf 1" (the
// app's own separator) or "Attic > Shelf 1", in the parent column or in the
// name column. A path is how two places with one name are told apart.
//
// A place at the top level that shares its name with one deeper down has no
// longer path to be told by, so its path is written with the separator in
// front: "› Garage" is the Garage in nothing, not the one in the House.

export const PATH_SEPARATOR = " › ";

/** A path as the export and the refusals write it, and the reader reads it. */
export function writtenPath(segs: readonly string[]): string {
  return segs.length === 1 ? `${PATH_SEPARATOR.trim()} ${segs[0]}` : segs.join(PATH_SEPARATOR);
}

/** Split a written place into its path, outermost first. */
export function pathSegments(written: string): string[] {
  return written
    .split(/\s*[›>]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** What a cell means for one metadata key, given what the place holds there.
 *  The export writes a plan or a list as JSON and a number as digits; written
 *  back as text they replaced the real thing, and every floor plan went blank.
 *  A cell that cannot stand in for a richer value refuses the file. */
export function metadataFromCell(key: string, cell: string, held: unknown): { value: unknown } | { refused: string } {
  // The cell the export writes for what is held says nothing new, whatever it
  // looks like: a note reading "[1, 2]" stays that note, not a list. A plan
  // that was once kept as text is still read back into a plan.
  if (held !== null && held !== undefined && (key !== "floorplan" || typeof held === "object") && csvText(held).trim() === cell.trim()) return { value: held };
  let structured: unknown;
  if (/^[{[]/.test(cell)) {
    try {
      structured = JSON.parse(cell);
    } catch {
      structured = undefined;
    }
  }
  const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (key === "floorplan" && !isObject(structured)) return { refused: `its floorplan column is not a whole floor plan, as the export writes one` };
  if (key === "floorplan") {
    const problem = planProblem(structured);
    if (problem) return { refused: `its floorplan column can't be used: ${problem}` };
  }
  if (structured !== undefined) return { value: structured };
  if (typeof held === "object" && held !== null) return { refused: `its "${key}" column is plain text, and would replace the list or set of values this place holds` };
  if (typeof held === "number" && cell.trim() !== "" && Number.isFinite(Number(cell))) return { value: Number(cell) };
  if (typeof held === "boolean" && (cell === "true" || cell === "false")) return { value: cell === "true" };
  return { value: cell };
}

const keyOf = (segs: string[]) => segs.map((s) => s.trim().toLowerCase()).join("\u0000");

export interface ImportRow {
  row_number: number;
  name: string;
  short_name: string | null;
  /** Null when the file does not say: a new place is an area, an existing one stays what it is. */
  kind: "area" | "container" | null;
  parent_key: string | null;
  match_value: string | null;
  metadata: Record<string, string>;
  /** The file has a parent column, so this name is a name, even with a > in it. */
  name_is_literal?: boolean;
  /** Undefined when the file has no such column: an existing place keeps its own. */
  description?: string | null;
  notes?: string | null;
  short_name_absent?: boolean;
}

export interface ExistingPlace {
  id: string;
  name: string;
  parent_id: string | null;
  metadata: Record<string, unknown> | null;
  kind?: "area" | "container";
  short_name?: string | null;
  description?: string | null;
  notes?: string | null;
}

/** Where a row's parent is: an existing place, an earlier row of this file, or
 *  the top level. */
export type ParentRef = { existing: string } | { row: number } | null;

export interface PlannedRow {
  row_number: number;
  /** The place's own name: the last segment when the name was written as a path. */
  name: string;
  short_name: string | null;
  kind: "area" | "container";
  match_value: string | null;
  metadata: Record<string, unknown>;
  description?: string | null;
  notes?: string | null;
  action: "create" | "update" | "unchanged";
  /** The existing place an update writes to. */
  id: string | null;
  parent: { key: string; resolved: boolean; path: string | null } | null;
  parentRef: ParentRef;
  /** The row's full path once its parent is known. */
  path: string | null;
  /** Why this row cannot be imported as written; the commit refuses the file. */
  error: string | null;
}

export interface ImportPlan {
  rows: PlannedRow[];
  /** Rows in an order where every parent comes before its children. */
  order: number[];
  blocking: Array<{ row_number: number; message: string }>;
}

/** Plan an import by place name (paths allowed), the default match. */
export function planByName(rows: ImportRow[], existing: ExistingPlace[]): ImportPlan {
  const byId = new Map(existing.map((e) => [e.id, e]));
  const existingPath = (id: string): string[] => {
    const segs: string[] = [];
    const seen = new Set<string>();
    for (let cur = byId.get(id); cur && !seen.has(cur.id); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
      seen.add(cur.id);
      segs.unshift(cur.name);
    }
    return segs;
  };
  const existingByPath = new Map<string, string>();
  const existingByName = new Map<string, string[]>();
  const existingByText = new Map<string, string[]>();
  for (const e of existing) {
    const segs = existingPath(e.id);
    existingByPath.set(keyOf(segs), e.id);
    existingByText.set(writtenPath(segs).toLowerCase(), segs);
    const k = e.name.trim().toLowerCase();
    existingByName.set(k, [...(existingByName.get(k) ?? []), e.id]);
  }

  // Each row: its own name, and where its parent is written (the parent
  // column, else the path prefix of a name written as a path).
  // A place's own name may hold a >, and the export writes such a parent as
  // that name, so a parent cell naming a place whole is that place.
  const namedWhole = new Set([...rows.map((r) => r.name.trim().toLowerCase()), ...existing.map((e) => e.name.trim().toLowerCase())]);
  // A path of places with a > or a › in their names is split where the names say.
  const parentPathOf = (cell: string, literal: boolean): string[] => {
    if (!literal) return pathSegments(cell);
    if (namedWhole.has(cell.toLowerCase())) return [cell];
    const known = existingByText.get(cell.toLowerCase());
    if (known) return known;
    const segs = cell.split(PATH_SEPARATOR.trim()).map((s) => s.trim()).filter(Boolean);
    return segs.every((s) => namedWhole.has(s.toLowerCase())) ? segs : pathSegments(cell);
  };
  const drafts = rows.map((r) => {
    const own = r.name_is_literal ? [r.name.trim()] : pathSegments(r.name);
    const name = own[own.length - 1] ?? r.name.trim();
    const parentCell = r.parent_key?.trim() ?? "";
    const parentSegs = parentCell ? parentPathOf(parentCell, r.name_is_literal === true) : own.slice(0, -1);
    const fromTop = /^[›>]/.test(parentCell) && !namedWhole.has(parentCell.toLowerCase());
    return { r, name, parentSegs, fromTop, path: null as string[] | null, parentRef: undefined as ParentRef | undefined, error: null as string | null };
  });
  const rowsNamed = new Map<string, number[]>();
  drafts.forEach((d, i) => {
    const k = d.name.toLowerCase();
    rowsNamed.set(k, [...(rowsNamed.get(k) ?? []), i]);
  });

  const describe = (i: number) => (drafts[i]!.path ? writtenPath(drafts[i]!.path!) : `row ${drafts[i]!.r.row_number}`);

  // Resolve parents until nothing more resolves: a parent defined later in the
  // file resolves once its own parent has.
  for (let progress = true; progress; ) {
    progress = false;
    drafts.forEach((d, i) => {
      if (d.parentRef !== undefined || d.error) return;
      if (d.parentSegs.length === 0) {
        d.parentRef = null;
        d.path = [d.name];
        progress = true;
        return;
      }
      const wanted = keyOf(d.parentSegs);
      if (d.parentSegs.length > 1 || d.fromTop) {
        // A path: a row of this file with that path, else an existing place.
        const row = drafts.findIndex((o, j) => j !== i && o.path && keyOf(o.path) === wanted);
        if (row >= 0) {
          d.parentRef = { row: row };
        } else if (existingByPath.has(wanted)) {
          d.parentRef = { existing: existingByPath.get(wanted)! };
        } else {
          // Not known yet; it may be a row whose own parent resolves later.
          const pending = drafts.some((o, j) => j !== i && !o.path && !o.error && o.name.toLowerCase() === d.parentSegs[d.parentSegs.length - 1]!.toLowerCase());
          if (pending) return;
          d.parentRef = undefined;
          d.error = `its parent "${d.parentSegs.join(PATH_SEPARATOR)}" is not a place, here or in the file`;
          progress = true;
          return;
        }
      } else {
        // A bare name: every row and every existing place with that name.
        const name = wanted;
        const rowsHere = (rowsNamed.get(name) ?? []).filter((j) => j !== i);
        const existingHere = (existingByName.get(name) ?? []).filter(
          // An existing place a row of this file will update is that row, not a second place.
          (id) => !rowsHere.some((j) => drafts[j]!.path && existingByPath.get(keyOf(drafts[j]!.path!)) === id),
        );
        const count = rowsHere.length + existingHere.length;
        if (count === 0) {
          d.error = `its parent "${d.parentSegs[0]}" is not a place, here or in the file`;
          progress = true;
          return;
        }
        if (count > 1) {
          if (rowsHere.some((j) => !drafts[j]!.path && !drafts[j]!.error)) return; // wait until their paths are known
          const options = [...rowsHere.map(describe), ...existingHere.map((id) => writtenPath(existingPath(id)))];
          d.error = `${countOf(count, "place")} are called "${d.parentSegs[0]}": write the parent as its path, one of ${options.map((o) => `"${o}"`).join(", ")}`;
          progress = true;
          return;
        }
        d.parentRef = rowsHere.length ? { row: rowsHere[0]! } : { existing: existingHere[0]! };
      }
      const ref = d.parentRef!;
      const parentPath = "row" in ref ? drafts[ref.row]!.path : existingPath(ref.existing);
      if (!parentPath) {
        d.parentRef = undefined;
        return;
      }
      d.path = [...parentPath, d.name];
      progress = true;
    });
  }
  for (const d of drafts) {
    // LOOP-SAFE: a plan of a file, nothing written; the import's own writes go through place-move's lock.
    if (d.parentRef === undefined && !d.error) d.error = "its parent is inside a loop of rows that name each other";
  }

  // Two rows with one path are one place written twice.
  const seenPath = new Map<string, number>();
  drafts.forEach((d) => {
    if (!d.path || d.error) return;
    const k = keyOf(d.path);
    const first = seenPath.get(k);
    if (first !== undefined) d.error = `it repeats row ${first}, "${d.path.join(PATH_SEPARATOR)}"`;
    else seenPath.set(k, d.r.row_number);
  });

  // A row whose parent row cannot be imported cannot be either.
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of drafts) {
      if (d.error || !d.parentRef || !("row" in d.parentRef)) continue;
      const p = drafts[d.parentRef.row]!;
      if (p.error) {
        d.error = `its parent, row ${p.r.row_number}, cannot be imported`;
        changed = true;
      }
    }
  }

  const planned: PlannedRow[] = drafts.map((d) => {
    const exact = d.path ? existingByPath.get(keyOf(d.path)) : undefined;
    // Not at that path yet, but the only place with this name: the row moves it,
    // as a re-import that changes a parent always has.
    const onlyByName = !exact && !d.error ? existingByName.get(d.name.toLowerCase()) : undefined;
    const moves = onlyByName?.length === 1 && (rowsNamed.get(d.name.toLowerCase())?.length ?? 0) === 1 ? onlyByName[0] : undefined;
    const id = exact ?? moves ?? null;
    const parentWritten = d.parentSegs.length ? d.parentSegs.join(PATH_SEPARATOR) : null;
    return {
      row_number: d.r.row_number,
      name: d.name,
      short_name: d.r.short_name,
      kind: d.r.kind ?? "area",
      match_value: d.r.match_value,
      metadata: d.r.metadata,
      description: d.r.description,
      notes: d.r.notes,
      action: id ? "update" : "create",
      id,
      parent: parentWritten
        ? { key: parentWritten, resolved: !!d.parentRef, path: d.path && d.path.length > 1 ? d.path.slice(0, -1).join(PATH_SEPARATOR) : null }
        : null,
      parentRef: d.parentRef ?? null,
      path: d.path ? d.path.join(PATH_SEPARATOR) : null,
      error: d.error,
    };
  });

  return finish(planned, drafts.map((d) => d.parentRef ?? null), rows, existing);
}

/** Plan an import matched on the person's own key column (an external id). */
export function planByKey(rows: ImportRow[], existing: ExistingPlace[], matchOn: string): ImportPlan {
  const existingByKey = new Map<string, string>();
  for (const e of existing) {
    const v = e.metadata?.[matchOn];
    if (v != null && v !== "") existingByKey.set(String(v).toLowerCase(), e.id);
  }
  const rowByKey = new Map<string, number>();
  const planned: PlannedRow[] = rows.map((r, i) => {
    const k = r.match_value?.toLowerCase() ?? null;
    let error: string | null = null;
    if (k) {
      const first = rowByKey.get(k);
      if (first !== undefined) error = `it repeats ${matchOn} "${r.match_value}" from row ${rows[first]!.row_number}`;
      else rowByKey.set(k, i);
    }
    const id = k ? existingByKey.get(k) ?? null : null;
    return {
      row_number: r.row_number, name: r.name, short_name: r.short_name, kind: r.kind ?? "area", match_value: r.match_value, metadata: r.metadata,
      description: r.description, notes: r.notes,
      action: id ? "update" : "create", id, parent: null, parentRef: null, path: null, error,
    };
  });
  const refs: ParentRef[] = rows.map((r, i) => {
    if (!r.parent_key) return null;
    const pk = r.parent_key.toLowerCase();
    const row = rowByKey.get(pk);
    const ref: ParentRef = row !== undefined && row !== i ? { row } : existingByKey.has(pk) ? { existing: existingByKey.get(pk)! } : null;
    planned[i]!.parent = { key: r.parent_key, resolved: !!ref, path: null };
    if (!ref) planned[i]!.error ??= `its parent ${matchOn} "${r.parent_key}" is not a place, here or in the file`;
    return ref;
  });
  planned.forEach((p, i) => (p.parentRef = refs[i] ?? null));
  return finish(planned, refs, rows, existing);
}

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** Text as a file carries it: the reader takes the space off its ends. */
const sameText = (a: string | null | undefined, b: unknown) => (a ?? "").trim() === (typeof b === "string" ? b : "").trim();

/** True when committing this row would leave the place exactly as it is. */
function writesNothingNew(p: PlannedRow, ref: ParentRef, planned: PlannedRow[], held: ExistingPlace): boolean {
  if (!sameText(p.name, held.name) || p.kind !== (held.kind ?? "area") || !sameText(p.short_name, held.short_name)) return false;
  // An older import kept these two in metadata, where the export still finds them.
  if (p.description !== undefined && !sameText(p.description, held.description ?? held.metadata?.description)) return false;
  if (p.notes !== undefined && !sameText(p.notes, held.notes ?? held.metadata?.notes)) return false;
  if (p.parent) {
    const parentId = !ref ? null : "existing" in ref ? ref.existing : planned[ref.row]!.id;
    if (parentId !== held.parent_id) return false;
  }
  return Object.entries(p.metadata).every(([key, value]) => same(value, held.metadata?.[key]));
}

/** One place holds one of a name (siblings.ts). A file matched by a key names
 *  its places by that key, so two of its rows can put two Shelf 1s in one
 *  rack, or move or rename a place onto a neighbour's name. Such a row is
 *  refused before anything lands, the way the page refuses it: the commit
 *  writes no duplicate nobody chose (#4115). A row that leaves its place where
 *  and as it is never is, so an import touching one of two old Shelf 1s still
 *  goes through. */
function oneOfANameInEachPlace(planned: PlannedRow[], refs: ParentRef[], holding: Map<string, ExistingPlace>): void {
  const slot = (parent: string | null, name: string) => `${parent ?? ""}\u0000${name.trim().toLowerCase()}`;
  const parentOf = (i: number): string | null => {
    const p = planned[i]!;
    const ref = refs[i] ?? null;
    if (!p.parent) return p.id ? (holding.get(p.id)?.parent_id ?? null) : null;
    if (!ref) return null;
    return "existing" in ref ? ref.existing : (planned[ref.row]!.id ?? `row:${ref.row}`);
  };
  const parentName = (i: number): string | null => {
    const ref = refs[i] ?? null;
    if (!planned[i]!.parent) {
      const at = planned[i]!.id ? holding.get(planned[i]!.id!)?.parent_id : null;
      return at ? (holding.get(at)?.name ?? null) : null;
    }
    if (!ref) return null;
    return "existing" in ref ? (holding.get(ref.existing)?.name ?? null) : planned[ref.row]!.name;
  };
  const inFile = new Set(planned.map((p) => p.id).filter((id): id is string => !!id));
  const taken = new Set<string>();
  for (const e of holding.values()) if (!inFile.has(e.id)) taken.add(slot(e.parent_id, e.name));
  const moving: number[] = [];
  planned.forEach((p, i) => {
    const held = p.id ? holding.get(p.id) : undefined;
    const here = slot(parentOf(i), p.name);
    if (held && here === slot(held.parent_id, held.name)) taken.add(here);
    else moving.push(i);
  });
  for (const i of moving) {
    const p = planned[i]!;
    const here = slot(parentOf(i), p.name);
    if (taken.has(here)) {
      const into = parentName(i);
      p.error ??= `${into ? `"${into}"` : "The top level"} would hold two places called "${p.name.trim()}". Rename one of them in the file`;
    } else taken.add(here);
  }
}

/** Order parents before children, and gather what blocks the commit. */
function finish(planned: PlannedRow[], refs: ParentRef[], rows: ImportRow[], existing: ExistingPlace[]): ImportPlan {
  const holding = new Map(existing.map((e) => [e.id, e]));
  planned.forEach((p, i) => {
    const r = rows[i]!;
    const held = p.id ? holding.get(p.id) : undefined;
    if (held) {
      if (r.kind === null) p.kind = held.kind ?? "area";
      if (r.short_name_absent) p.short_name = held.short_name ?? null;
    }
    const metadata: Record<string, unknown> = {};
    for (const [key, cell] of Object.entries(r.metadata)) {
      const read = metadataFromCell(key, cell, held?.metadata?.[key]);
      if ("refused" in read) p.error ??= read.refused;
      else metadata[key] = read.value;
    }
    p.metadata = metadata;
  });
  planned.forEach((p, i) => {
    const held = p.id ? holding.get(p.id) : undefined;
    if (held && !p.error && writesNothingNew(p, refs[i] ?? null, planned, held)) p.action = "unchanged";
  });
  oneOfANameInEachPlace(planned, refs, holding);
  const order: number[] = [];
  const state = new Map<number, "doing" | "done">();
  const visit = (i: number) => {
    if (state.get(i) === "done") return;
    if (state.get(i) === "doing") {
      // LOOP-SAFE: a plan of a file, nothing written.
      planned[i]!.error ??= "its parent is inside a loop of rows that name each other";
      return;
    }
    state.set(i, "doing");
    const ref = refs[i];
    if (ref && "row" in ref) visit(ref.row);
    state.set(i, "done");
    order.push(i);
  };
  planned.forEach((_, i) => visit(i));
  const blocking = planned.filter((p) => p.error).map((p) => ({ row_number: p.row_number, message: p.error! }));
  return { rows: planned, order, blocking };
}
