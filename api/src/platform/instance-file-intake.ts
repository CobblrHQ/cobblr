// "Each dropped file becomes a record": a table's file intake.
//
// A bundle declares it on an instance (`file_intake`): Yarn's Patterns table
// says every PDF dropped on it is a pattern, with that PDF attached as its
// pattern. The files themselves arrive through core-files' one intake (the
// Files page's door: plain files or a zip, deduped by their bytes), which
// answers a line per file. This takes those lines and makes the records.
//
// Kind-agnostic on purpose. The record is made through the kind's own create
// endpoint, as the person (the same door carry-replay uses), its title field
// found by role, and the file attached through platform().files. Nothing here
// names a module.
//
// What would be expensive, and so is held here:
//   - a second record for a file a record already owns (a re-import, a zip
//     holding patterns imported before): platform().files.attachmentsOfFile
//     is asked first, and the owner is answered instead;
//   - a file moved out of the folder the person keeps it in: a duplicate line
//     is linked where it is, never moved;
//   - a stray key in a record's custom fields: only a declared choice lands
//     in the folder field, matched to the choice's own spelling.
import { meta } from "../db/meta.js";
import { signSession } from "../auth/jwt.js";
import { listKindsForOrg } from "./entities.js";
import { platform, type EntityKindRecord, type FileIntakeDecl } from "@cobblr/platform-contract";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { lineMime, mimeMatches } from "./intake-mime.js";

export { lineMime, mimeMatches };

export type { FileIntakeDecl };

/** One line of core-files' intake answer, as the web hands it on. */
export interface IntakeLineIn {
  status: string;
  filename: string;
  path?: string;
  file_id?: string;
  mime_type?: string;
  /** The zip the file came out of; set by the intake door for a zip's files. */
  zip?: string;
}

export interface IntakeOutcome {
  filename: string;
  path: string;
  /** created: a new record owns the file. existing: a record already did.
   *  attached: another file of a zip, kept on that zip's record. skipped: not a
   *  file for this table (or not stored). failed: see reason. */
  outcome: "created" | "existing" | "attached" | "skipped" | "failed";
  record_id?: string;
  title?: string;
  reason?: string;
}

/** A record's title from its file's name: "granny_square-blanket_v2.pdf" →
 *  "granny square blanket v2". The name is what the person saved it as. */
export function titleFromFilename(filename: string): string {
  const base = filename.split("/").pop() ?? filename;
  const t = base
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/[_]+/g, " ")
    .replace(/(?<=\S)-(?=\S)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t || base;
}

/** The choice a zip's top folder names, in the choice's own spelling, or null. */
export function choiceFromPath(path: string | undefined, choices: readonly string[]): string | null {
  if (!path || !path.includes("/")) return null;
  const top = path.split("/")[0]!.trim().toLowerCase();
  return choices.find((c) => c.trim().toLowerCase() === top) ?? null;
}

/** The lines of a batch, each zip's together: one entry per zip, in the order
 *  the zips first appear, and the loose lines (no zip) apart. */
export function splitByZip(lines: readonly IntakeLineIn[]): { zips: Array<{ zip: string; lines: IntakeLineIn[] }>; loose: IntakeLineIn[] } {
  const zips = new Map<string, IntakeLineIn[]>();
  const loose: IntakeLineIn[] = [];
  for (const l of lines) {
    if (!l.zip) loose.push(l);
    else zips.set(l.zip, [...(zips.get(l.zip) ?? []), l]);
  }
  return { zips: [...zips].map(([zip, ls]) => ({ zip, lines: ls })), loose };
}

export function kindForInstance(kinds: EntityKindRecord[], instance: string): EntityKindRecord | null {
  return kinds.find((k) => k.instance_name === instance && (k.endpoints?.create ?? null) !== null) ?? null;
}

/** Make a record for every file line that is this table's, and link a file a
 *  record already owns to that record. */
export async function intakeFiles(opts: {
  orgId: string;
  slug: string;
  userId: string;
  instance: string;
  decl: FileIntakeDecl;
  lines: IntakeLineIn[];
  /** Answers to `ask`, for the whole batch. Only asked fields are taken. */
  values?: Record<string, string>;
  /** A record described by a page (Save from a link), not by a file's name:
   *  its own title, what the page told, and the record this link already made
   *  (so a second save changes nothing). With it, a batch of one zip that
   *  holds no file of the table's own kind (a page offering only pictures)
   *  still makes the record, keeping those pictures. */
  record?: { title: string; description?: string; metadata?: Record<string, string>; existingId?: string | null; link?: string; linkField?: string };
}): Promise<IntakeOutcome[]> {
  const { orgId, slug, instance, decl } = opts;
  const k = kindForInstance(await listKindsForOrg(orgId), instance);
  if (!k) throw Object.assign(new Error("This table cannot make records from files."), { code: "no_create" });
  // An instance kind ("designs:item") attaches under its module's primary type
  // (projects/project), the way the record's own files panel reads them.
  const sourceType = k.instance_name ? await baseTypeOf(orgId, k) : (k.id.split(":")[1] ?? "item");
  const destinationOwner = async (owners: Array<{ role: string | null; source_module: string; source_type: string; source_id: string }>) => {
    for (const owner of owners) {
      if (owner.role !== decl.role || owner.source_module !== k.module_name || owner.source_type !== sourceType) continue;
      const record = await platform().entities.lookup(orgId, k.id, owner.source_id);
      if (record) return owner;
    }
    return null;
  };
  const titleField = (k.fields ?? []).find((f) => f.role === "title")?.name ?? "name";

  // The folder field's choices, from the table's own field definition.
  let folderChoices: string[] = [];
  if (decl.folder_field) {
    const def = await meta
      .selectFrom("module_field_defs")
      .select(["choices"])
      .where("org_id", "=", orgId)
      .where("entity_kind", "=", k.id)
      .where("name", "=", decl.folder_field)
      .executeTakeFirst();
    const c = (def as { choices?: unknown } | undefined)?.choices;
    folderChoices = Array.isArray(c) ? c.filter((x): x is string => typeof x === "string") : [];
  }
  const asked = new Set(decl.ask ?? []);
  const values: Record<string, string> = {};
  for (const [key, v] of Object.entries(opts.values ?? {})) if (asked.has(key) && typeof v === "string" && v.trim()) values[key] = v.trim();

  const session = await signSession(opts.userId);
  const base = `${selfOrigin()}/api/v1/orgs/${encodeURIComponent(slug)}/instances/${encodeURIComponent(instance)}`;
  const out: IntakeOutcome[] = [];
  // One file, one record, within a batch too: the same bytes twice in one zip
  // answer as the one file, and must not make two records.
  const madeFor = new Map<string, string>();

  const grouped = decl.group === "zip" ? splitByZip(opts.lines) : { zips: [], loose: opts.lines as IntakeLineIn[] };
  // A page saved with nothing to keep from it (no picture came through) is
  // still a record: its name, its link and its credit.
  if (opts.record && !grouped.zips.length) grouped.zips.push({ zip: opts.record.title, lines: [] });

  /** Make this table's record, as the person; the id, or why not. */
  const makeRecord = async (title: string, metadata: Record<string, string>, description?: string): Promise<{ id: string; existing: boolean } | { error: string }> => {
    const res = await apiFetch(`${base}${k.endpoints!.create}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...(opts.record?.link ? { intake_link: opts.record.link, intake_link_field: opts.record.linkField } : {}), [titleField]: title, ...(description ? { description } : {}), ...(Object.keys(metadata).length ? { metadata } : {}) }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      return { error: err?.error?.message ?? `could not make it (HTTP ${res.status})` };
    }
    const made = (await res.json()) as { id?: string; item?: { id?: string } };
    const id = made.id ?? made.item?.id;
    return id ? { id, existing: res.status === 200 } : { error: "made, but the table did not say which record" };
  };

  // One zip, one record: every file of the zip is kept on it, the ones that
  // are this table's own kind of file as its `role`, the rest by companion.
  for (const { zip, lines } of grouped.zips) {
    const said = (line: IntakeLineIn, o: Omit<IntakeOutcome, "filename" | "path">): void => void out.push({ filename: line.filename, path: line.path || line.filename, ...o });
    const stored = lines.filter((l) => (l.status === "stored" || l.status === "duplicate") && l.file_id);
    for (const l of lines) if (!stored.includes(l)) said(l, { outcome: "skipped", reason: l.status === "too_big" ? "too big to store" : `not stored (${l.status})` });
    const roleOf = (l: IntakeLineIn): string | null =>
      mimeMatches(lineMime(l), decl.accept) ? decl.role : ((decl.companions ?? []).find((c) => mimeMatches(lineMime(l), c.accept))?.role ?? null);
    const kept = stored.filter((l) => roleOf(l));
    for (const l of stored) if (!kept.includes(l)) said(l, { outcome: "skipped", reason: "kept in Files, but not a file this table keeps" });
    const primaries = kept.filter((l) => roleOf(l) === decl.role);
    if (!primaries.length && !opts.record) {
      for (const l of kept) said(l, { outcome: "skipped", reason: "kept in Files: nothing in this zip makes a record here" });
      continue;
    }
    try {
      let owner: string | null = opts.record?.existingId ?? null;
      for (const p of owner || opts.record?.link ? [] : primaries) {
        const owners = (await platform().files.attachmentsOfFile(orgId, p.file_id!)) ?? [];
        owner = (await destinationOwner(owners))?.source_id ?? null;
        if (owner) break;
      }
      const title = opts.record?.title ?? titleFromFilename(zip);
      let recordId = owner;
      let fresh = false;
      if (!recordId) {
        const metadata: Record<string, string> = { ...values, ...(opts.record?.metadata ?? {}) };
        const fromFolder = decl.folder_field && primaries[0] ? choiceFromPath(primaries[0].path, folderChoices) : null;
        if (decl.folder_field && fromFolder) metadata[decl.folder_field] = fromFolder;
        const made = await makeRecord(title, metadata, opts.record?.description);
        if ("error" in made) {
          for (const l of kept) said(l, { outcome: "failed", reason: made.error });
          continue;
        }
        recordId = made.id;
        fresh = !made.existing;
      }
      let led = false;
      if (!kept.length) out.push({ filename: title, path: title, outcome: fresh ? "created" : "existing", record_id: recordId, title });
      for (const l of kept) {
        const role = roleOf(l)!;
        const r = await platform().files.attach(orgId, { fileId: l.file_id!, source_module: k.module_name, source_type: sourceType, source_id: recordId, role });
        const first = fresh && !led;
        if (first) led = true;
        said(l, first ? { outcome: "created", record_id: recordId, title } : r?.existed ? { outcome: "existing", record_id: recordId } : { outcome: "attached", record_id: recordId });
      }
    } catch (err) {
      for (const l of kept) said(l, { outcome: "failed", reason: (err as Error).message });
    }
  }

  for (const line of grouped.loose) {
    const path = line.path || line.filename;
    const said = (o: Omit<IntakeOutcome, "filename" | "path">): void => void out.push({ filename: line.filename, path, ...o });
    if ((line.status !== "stored" && line.status !== "duplicate") || !line.file_id) {
      said({ outcome: "skipped", reason: line.status === "too_big" ? "too big to store" : `not stored (${line.status})` });
      continue;
    }
    if (!mimeMatches(lineMime(line), decl.accept)) {
      said({ outcome: "skipped", reason: "kept in Files, but not a file this table makes records from" });
      continue;
    }
    try {
      const already = madeFor.get(line.file_id);
      if (already) {
        said({ outcome: "existing", record_id: already });
        continue;
      }
      const owners = (await platform().files.attachmentsOfFile(orgId, line.file_id)) ?? [];
      const owner = await destinationOwner(owners);
      if (owner) {
        madeFor.set(line.file_id, owner.source_id);
        said({ outcome: "existing", record_id: owner.source_id });
        continue;
      }
      const title = titleFromFilename(line.filename);
      const metadata: Record<string, string> = { ...values };
      const fromFolder = decl.folder_field ? choiceFromPath(line.path, folderChoices) : null;
      if (decl.folder_field && fromFolder) metadata[decl.folder_field] = fromFolder;
      const made = await makeRecord(title, metadata);
      if ("error" in made) {
        said({ outcome: "failed", reason: made.error });
        continue;
      }
      const id = made.id;
      await platform().files.attach(orgId, { fileId: line.file_id, source_module: k.module_name, source_type: sourceType, source_id: id, role: decl.role });
      madeFor.set(line.file_id, id);
      said({ outcome: "created", record_id: id, title });
    } catch (err) {
      said({ outcome: "failed", reason: (err as Error).message });
    }
  }
  return out;
}

/** The entity type a kind's records are attached under (projects:project →
 *  "project"), for an instance kind whose id is the instance's own. */
async function baseTypeOf(orgId: string, k: EntityKindRecord): Promise<string> {
  const kinds = await listKindsForOrg(orgId);
  const baseKind = kinds.find((b) => b.module_name === k.module_name && !b.instance_name && b.is_primary);
  return baseKind ? baseKind.id.split(":")[1] ?? "item" : "item";
}
