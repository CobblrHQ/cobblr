// Moving a whole business over: templates, reading the files, practising on a
// copy of the workspace, then the real load.
//
//   GET  /cutover/templates           every sheet and its columns
//   GET  /cutover/template.xlsx       all of them as one workbook
//   GET  /cutover/template/:entity.csv  one of them
//   GET  /cutover/sources             the old systems loaded from, with their mapping
//   POST /cutover/read                what the files hold; writes nothing
//   POST /cutover/run                 { mode: practice | real }
//   GET  /cutover/runs, /cutover/runs/:id
//   POST /cutover/runs/:id/discard    delete a practice's copy
//
// A practice makes the copy through the api's own routes with the person's own
// session, so their plan, their rights and the log all apply as if by hand.

import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { CUTOVER_ENTITIES, CUTOVER_TEMPLATES } from "@cobblr/platform-contract/cutover";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import type { ImportDb } from "../db.js";
import { readTabs, type SavedMapping } from "../services/cutover-read.js";
import { CUTOVER_QUEUE, targetOf, workFingerprint } from "../services/cutover-run.js";
import { templateCsv, templateWorkbook } from "../services/cutover-templates.js";
import { MAX_FILE_BYTES, readWorkbook, SheetReadError } from "../services/sheet-read.js";
import { requireRole } from "./util.js";

export const cutoverRouter = Router({ mergeParams: true });

const Mapping = z.record(z.string().max(255), z.object({
  entity: z.enum(CUTOVER_ENTITIES).nullable(),
  columns: z.record(z.string().max(60), z.string().max(500).nullable()).optional(),
}));
const ReadBody = z.object({
  source: z.string().trim().min(1).max(80),
  files: z.array(z.object({ filename: z.string().min(1).max(255), file_b64: z.string().min(1).max(Math.ceil((MAX_FILE_BYTES * 4) / 3) + 4) })).min(1).max(20),
  mapping: Mapping.optional(),
  locale: optionalText(35),
});
const RunBody = ReadBody.extend({ mode: z.enum(["practice", "real"]),
  /** The fingerprint /cutover/read gave for what the person is looking at. */
  fingerprint: optionalText(64) });

type Tenant = { org: { id: string; name: string }; db: ImportDb };
const tenantOf = (req: Request) => (req as unknown as { tenant: Tenant }).tenant;
const userOf = (req: Request) => (req as unknown as { session?: { id?: string } }).session?.id ?? null;

class Refused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: (e?: unknown) => void) => {
  // Which records a whole business comes in as is the admin tier's call.
  if (!requireRole(req, res, "owner", "admin")) return;
  fn(req, res).catch((e: unknown) => {
    if (e instanceof SheetReadError) res.status(e.code === "too-big" ? 413 : 400).json({ error: { code: e.code, message: e.message } });
    else if (e instanceof Refused) res.status(e.status).json({ error: { code: e.code, message: e.message } });
    else next(e);
  });
};
function bodyOf<T extends z.ZodTypeAny>(schema: T, req: Request): z.infer<T> {
  const p = schema.safeParse(req.body);
  if (!p.success) throw new Refused(400, "bad_body", invalidBodyMessage(p.error.issues));
  return p.data as z.infer<T>;
}

async function readFiles(req: Request, body: z.infer<typeof ReadBody>) {
  const saved = await tenantOf(req).db.selectFrom("core_import_sources").select("mapping").where("name", "=", body.source).executeTakeFirst();
  const mapping: SavedMapping = { ...saved?.mapping, ...body.mapping };
  const sheets = body.files.flatMap((f) => {
    const read = readWorkbook(new Uint8Array(Buffer.from(f.file_b64, "base64")), f.filename);
    return read.map((sheet) => ({ file: f.filename, sheet, only: /\.(csv|tsv)$/i.test(f.filename) }));
  });
  const names = sheets.map((s) => (s.only ? s.file : s.sheet.name));
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Refused(400, "same_sheet_twice", `Two sheets are called ${twice}. Rename one, or leave one out.`);
  return { mapping, ...readTabs(sheets, mapping, body.locale ?? req.headers["accept-language"]?.split(",")[0]?.trim()) };
}

/** One of this api's own routes, asked as the person. */
async function asPerson<T>(req: Request, method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${selfOrigin()}/api/v1${path}`, {
    method,
    headers: {
      authorization: String(req.headers.authorization ?? ""), "content-type": "application/json",
      ...(req.headers["accept-language"] ? { "accept-language": req.headers["accept-language"] } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // import-swallow-ok: an answer that is not JSON is refused below by its status, and the run is marked failed with it
  const out = (await res.json().catch(() => null)) as (T & { error?: { code?: string; message?: string } }) | null;
  if (!res.ok) throw new Refused(res.status, out?.error?.code ?? "refused", out?.error?.message ?? `The practice workspace could not be set up (${res.status}).`);
  return out as T;
}

const RUN = ["id", "created_at", "source", "mode", "target_slug", "status", "filenames", "fingerprint", "report", "error", "finished_at", "discarded_at"] as const;

// AI-REACH: exempt the columns of the files a person fills in; the guide has them in words
cutoverRouter.get("/cutover/templates", wrap(async (_req, res) => { res.json({ templates: CUTOVER_TEMPLATES }); }));

// AI-REACH: exempt a file a person downloads and fills in
cutoverRouter.get("/cutover/template.xlsx", wrap(async (_req, res) => {
  res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("content-disposition", 'attachment; filename="cutover-templates.xlsx"');
  res.send(templateWorkbook());
}));

// AI-REACH: exempt a file a person downloads and fills in
cutoverRouter.get("/cutover/template/:entity.csv", wrap(async (req, res) => {
  const entity = CUTOVER_ENTITIES.find((e) => e === req.params.entity);
  if (!entity) throw new Refused(404, "not_found", "There is no such template.");
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="${entity}.csv"`);
  res.send(templateCsv(entity));
}));

// AI-REACH: exempt the saved mappings of files a person uploads
cutoverRouter.get("/cutover/sources", wrap(async (req, res) => {
  // list-cap-ok: the systems one business moves from; a handful
  res.json({ items: await tenantOf(req).db.selectFrom("core_import_sources").select(["name", "mapping", "updated_at"]).orderBy("updated_at", "desc").limit(50).execute() });
}));

// AI-REACH: exempt reads files a person uploads; an assistant holds no file to send
cutoverRouter.post("/cutover/read", wrap(async (req, res) => {
  const { tabs, work } = await readFiles(req, bodyOf(ReadBody, req));
  res.json({ fingerprint: workFingerprint(work), tabs: tabs.map((t) => ({ ...t, problem_count: t.problems.length, problems: t.problems.slice(0, 50) })) });
}));

// AI-REACH: exempt loads files a person uploads; an assistant holds no file to send
cutoverRouter.post("/cutover/run", wrap(async (req, res) => {
  const body = bodyOf(RunBody, req);
  const { db, org } = tenantOf(req);
  const slug = String(req.params.slug);
  const { tabs, work, mapping } = await readFiles(req, body);
  const short = tabs.find((t) => t.entity && t.rows > 0 && t.missing.length);
  if (short) throw new Refused(400, "missing_column", `${short.sheet} has no column for ${short.missing.join(", ")}. Pick one, or leave the sheet out.`);
  if (!Object.values(work.entities).some((r) => r.length)) throw new Refused(400, "nothing_to_load", "None of these sheets has a row to bring in.");

  const fingerprint = workFingerprint(work);
  if (body.fingerprint && body.fingerprint !== fingerprint) throw new Refused(409, "read_differently", "The files read differently now than on your screen, so nothing was loaded. Add them again and check the sheets.");

  const kept = JSON.stringify({ ...mapping, ...Object.fromEntries(tabs.map((t) => [t.sheet, { entity: t.entity, columns: t.columns }])) });
  // jsonb-replace-ok: the mapping is read, merged with this one and written whole
  await db.insertInto("core_import_sources").values({ name: body.source, mapping: kept }).onConflict((oc) => oc.column("name").doUpdateSet({ mapping: kept, updated_at: new Date() })).execute();

  // A practice whose copy was never finished (a restart in the middle) must not hold the source for good.
  await db.updateTable("core_import_cutover_runs").set({ status: "failed", error: "It stopped before the copy was ready. Practise again.", finished_at: new Date() })
    .where("source", "=", body.source).where("status", "=", "queued").where("work", "is", null).where("created_at", "<", new Date(Date.now() - 15 * 60_000)).execute();
  const run = await db.insertInto("core_import_cutover_runs")
    .values({ created_by: userOf(req), source: body.source, mode: body.mode, target_org: body.mode === "real" ? org.id : null, target_slug: body.mode === "real" ? slug : null, filenames: JSON.stringify(body.files.map((f) => f.filename)), fingerprint, work: null, report: null, error: null, finished_at: null, discarded_at: null })
    .onConflict((oc) => oc.column("source").where("status", "in", ["queued", "running"]).doNothing()).returning("id").executeTakeFirst();
  if (!run) throw new Refused(409, "busy", `A load from ${body.source} is still running. Wait for it to finish.`);
  const set = (v: Record<string, unknown>) => db.updateTable("core_import_cutover_runs").set(v).where("id", "=", run.id).execute();

  try {
    if (body.mode === "practice") {
      // A copy still open takes the next practice too: that is how loading a newer export over an older one is tried.
      const open = await db.selectFrom("core_import_cutover_runs").select(["mode", "target_slug"]).where("source", "=", body.source).where("mode", "=", "practice").where("status", "=", "done").where("discarded_at", "is", null).where("created_by", "=", userOf(req)).orderBy("created_at", "desc").limit(1).executeTakeFirst();
      const there = open?.target_slug ? await asPerson(req, "GET", `/orgs/${open.target_slug}/trial`).then(() => true, () => false) : false;
      const copy = there ? await targetOf(org.id, open!) : null;
      if (copy) await set({ target_org: copy, target_slug: open!.target_slug });
      else {
        const { manifest } = await asPerson<{ manifest: unknown }>(req, "GET", `/orgs/${slug}/blueprint/export`);
        // Its number comes first, so its address differs from every copy before it, a thrown away one too, however long the workspace's name is.
        const { n } = await db.selectFrom("core_import_cutover_runs").select((eb) => eb.fn.countAll<string>().as("n")).where("mode", "=", "practice").executeTakeFirstOrThrow();
        const made = await asPerson<{ org: { id: string }; slug: string }>(req, "POST", "/orgs", { name: `Practice ${n}: ${org.name}`.slice(0, 120) });
        await set({ target_org: made.org.id, target_slug: made.slug });
        await asPerson(req, "POST", `/orgs/${made.slug}/blueprint/install`, { manifest, confirm: true });
      }
    }
    await set({ work: JSON.stringify(work) });
    await platform().queue.enqueue({ orgId: org.id, queue: CUTOVER_QUEUE, payload: { runId: run.id } });
  } catch (e) {
    await set({ status: "failed", work: null, error: e instanceof Refused ? e.message : "The practice workspace could not be set up. Try again.", finished_at: new Date() });
    throw e;
  }
  res.status(202).json({ run_id: run.id });
}));

// AI-REACH: exempt the runs of files a person uploaded, read on the page that loads them
cutoverRouter.get("/cutover/runs", wrap(async (req, res) => {
  // list-cap-ok: the latest practices and loads, which are what is compared; not an archive
  res.json({ items: await tenantOf(req).db.selectFrom("core_import_cutover_runs").select(RUN).orderBy("created_at", "desc").limit(25).execute() });
}));

async function runOf(req: Request) {
  const id = z.string().uuid().safeParse(req.params.id);
  const run = id.success ? await tenantOf(req).db.selectFrom("core_import_cutover_runs").select([...RUN, "target_org"]).where("id", "=", id.data).executeTakeFirst() : undefined;
  if (!run) throw new Refused(404, "not_found", "There is no such load.");
  return run;
}

// AI-REACH: exempt the runs of files a person uploaded, read on the page that loads them
// UI-REACH: one load by its id, for a script that waits on it; the page reads the list, which holds the same rows
cutoverRouter.get("/cutover/runs/:id", wrap(async (req, res) => {
  const { target_org: _org, ...run } = await runOf(req);
  res.json(run);
}));

// AI-REACH: exempt deletes a workspace, which is its owner's to do on the page
cutoverRouter.post("/cutover/runs/:id/discard", wrap(async (req, res) => {
  const { db, org } = tenantOf(req);
  const run = await runOf(req);
  if (run.mode !== "practice" || !run.target_slug) throw new Refused(409, "not_a_practice", "Only a practice has a copy to discard.");
  const busy = await db.selectFrom("core_import_cutover_runs").select("id").where("target_slug", "=", run.target_slug).where("status", "in", ["queued", "running"]).executeTakeFirst();
  if (busy) throw new Refused(409, "busy", "The practice is still running. Discard it once it has finished.");
  if (!run.discarded_at) {
    const copy = await targetOf(org.id, run);
    // The stored id only ever explains a refusal: a copy that still exists under another address is left alone.
    if (!copy && run.target_org && (await platform().orgs.get(run.target_org).then((o) => !!o && o.slug !== run.target_slug))) throw new Refused(409, "moved", "The practice workspace has a new address. Delete it from its own settings.");
    if (copy) await asPerson(req, "DELETE", `/orgs/${run.target_slug}`);
    await db.updateTable("core_import_cutover_runs").set({ discarded_at: new Date() }).where("target_slug", "=", run.target_slug).execute();
  }
  res.json({ ok: true });
}));
