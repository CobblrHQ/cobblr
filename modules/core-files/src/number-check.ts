import { countOf } from "@cobblr/platform-contract/plural";
import { openRecordPath } from "@cobblr/platform-contract/instance-detail";
import { sql } from "kysely";
import { registerNumberCheck, readNumberPages, type NumberDifference } from "@cobblr/platform-contract/number-checks";
import { driver } from "./api/storage.js";

/** Previews made while a picture is read. One that turns out not to be a
 *  picture keeps the first preview beside its original, named by nothing. */
const PREVIEWS: ReadonlySet<string> = new Set(["medium.jpg", "thumb.jpg"]);
/** Bytes this new may belong to an upload whose record is still being saved. */
const ARRIVING_MS = 10 * 60 * 1000;

registerNumberCheck({
  id: "core-files.records", module: "core-files", name: "File records and stored files", timeoutMs: 60000, runLast: true,
  compares: "Files on record against the files stored, both ways.",
  limits: "It looks for the file, not at what is inside. A file added in the last ten minutes is left alone.",
  async run(context) {
    const result = await readNumberPages(context, sql<NumberDifference>`select a.id::text, 'Attachment with no file' as label, '/files' as href
      from core_files_attachments a left join core_files_files f on f.id = a.file_id where f.id is null`);
    const store = driver();
    if (!store.exists && !store.listPaths) return { ...result, notCompared: { count: null, reason: "This file storage cannot say what it holds, so stored files were not compared." } };
    const add = (id: string, label: string, href = "/files") => {
      result.count++;
      if (result.examples.length < 5) result.examples.push({ id, label, href });
    };
    const report = (note: string) => context.progress?.(`${note}, ${countOf(result.count, "difference")} so far.`, result.count, result.examples);
    const key = (id: string, path: string) => JSON.stringify([id, path]);
    const named = new Set<string>();
    const recorded = new Set<string>();
    const arriving = Date.now() - ARRIVING_MS;
    const required = new Map<string, { id: string; path: string }>();
    let after = "";
    let records = 0;
    for (;;) {
      context.signal.throwIfAborted();
      const page = await sql<{ id: string; variants: Record<string, {path: string}>; required: boolean }>`select id::text, variants,
        (same_as is null and deleted_at is null) as required from core_files_files
        ${after ? sql`where id > ${after}::uuid` : sql``} order by core_files_files.id limit 500`.execute(context.db);
      for (const file of page.rows) {
        recorded.add(file.id);
        for (const variant of Object.values(file.variants)) {
          const name = key(file.id, variant.path);
          named.add(name);
          if (file.required) required.set(name, { id: file.id, path: variant.path });
        }
      }
      records += page.rows.length;
      report(`${countOf(records, "file record")} read`);
      if (page.rows.length < 500) break;
      after = page.rows[page.rows.length - 1]!.id;
    }
    const stored = new Map<string, { id: string; path: string; storedAt?: Date }>();
    if (store.listPaths) {
      for await (const file of store.listPaths(context.orgId, context.signal)) {
        context.signal.throwIfAborted();
        stored.set(key(file.fileId, file.path), { id: file.fileId, path: file.path, storedAt: file.storedAt });
        report(`${countOf(records, "file record")} read, ${countOf(stored.size, "stored file")} listed`);
      }
    }
    let looked = 0;
    const total = new Set([...required.keys(), ...stored.keys()]).size;
    for (const [name, file] of required) {
      context.signal.throwIfAborted();
      const present = store.listPaths ? stored.has(name) : await store.exists!(context.orgId, file.id, file.path);
      if (!present) add(file.id, "A named file is missing", openRecordPath("core-files:file", file.id));
      report(`${(++looked).toLocaleString()} of ${countOf(total, "file")} looked at`);
    }
    for (const [name, file] of stored) {
      if (required.has(name)) continue;
      context.signal.throwIfAborted();
      const expected = named.has(name) || (recorded.has(file.id) && PREVIEWS.has(file.path)) || (!!file.storedAt && file.storedAt.getTime() > arriving);
      if (!expected) add(file.id, "A stored file has no record naming it");
      report(`${(++looked).toLocaleString()} of ${countOf(total, "file")} looked at`);
    }
    return { ...result, ...(store.listPaths ? {} : { notCompared: { count: null, reason: "This file storage cannot list what it holds, so stored files with no record were not looked for." } }) };
  },
});
