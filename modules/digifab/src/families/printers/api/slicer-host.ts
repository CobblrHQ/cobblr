// The slicer's door (print from your slicer, #10068): the part of OctoPrint's
// public REST API that a slicer's "OctoPrint" printer connection calls, at
// /modules/digifab/slicer-host/<farm | printer's machine id>/api/...
// https://docs.octoprint.org/en/master/api/
//
// A personal API key with a slicer:upload:<address> scope reaches that address and nothing
// else (api/src/auth/scopes.ts); it arrives as X-Api-Key or a Bearer token,
// never in the address. Every route asks for the right to start a print, so a
// person who lost it gets a red Test and can upload nothing.
import { Router, type Request, type Response, type NextFunction } from "express";
import { uploadOne } from "@cobblr/platform-contract";
import { uploadedFile } from "@cobblr/platform-contract/upload";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { sessionUser, tenantContext, tenantDb } from "../../../db.js";
import { asyncHandler } from "../../../api/util.js";
import { FARM, printerOfTarget, receiveSlicerUpload } from "../slicer-host/door.js";
import { checkUpload, cleanUploadName, kindOfName } from "../slicer-host/upload-file.js";
import { reserveUpload } from "../slicer-host/budget.js";
import { slicerRate } from "../slicer-host/rate.js";

/** What the version probe says. Slicers require the `api` key and a text that begins "OctoPrint". */
export const SERVER_VERSION = "1.10.0";

export const slicerHostRouter = Router({ mergeParams: true });

const say = (res: Response, status: number, sentence: string): void => {
  res.status(status).type("text/plain").send(sentence);
};

/** The right to start a print, and a printer that is there. */
async function door(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = sessionUser(req)?.id;
  if (!userId) return say(res, 401, "Send your key from Cobblr as the API key.");
  // Only a key made for a slicer. A signed-in page, an assistant or a script's token starts a print by the page's own Start, which asks first.
  const key = (req as unknown as { session?: { token_scopes?: string[] | null; api_token_id?: string | null } }).session;
  // The key is for this address and nothing else: a printer's key does not work at another printer's, or the farm's.
  if (key?.token_scopes?.length !== 1 || key.token_scopes[0] !== `slicer:upload:${req.params.target}`) {
    return say(res, 403, "Use a key made on the \"Print from your slicer\" card for this address.");
  }
  const wait = slicerRate(key.api_token_id ?? userId, req.method === "POST" ? "upload" : "read");
  if (wait) {
    res.setHeader("Retry-After", String(wait));
    return say(res, 429, `Too many requests from this key. Try again in ${wait} seconds.`);
  }
  if (!(await requireCapability(req, res, "digifab:send"))) return;
  const target = req.params.target!;
  if (target !== FARM && !(await printerOfTarget(tenantDb(req), target))) return say(res, 404, "Cobblr has no printer at this address. Copy the address from the printer's page again.");
  next();
}
const guard = (req: Request, res: Response, next: NextFunction): void => {
  door(req, res, next).catch(next);
};

// A slicer shows an error's body as it came ("HTTP 409: <body>"), so every refusal from this door is one plain sentence.
slicerHostRouter.use((_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
    if (res.statusCode < 400 || typeof message !== "string") return json(body);
    return res.type("text/plain").send(message);
  };
  next();
});

slicerHostRouter.get("/:target/api/version", guard, (_req, res) => {
  res.json({ api: "0.1", server: SERVER_VERSION, text: `OctoPrint ${SERVER_VERSION}` });
});
slicerHostRouter.get("/:target/api/server", guard, (_req, res) => {
  res.json({ version: SERVER_VERSION, safemode: null });
});
slicerHostRouter.get("/:target/api/connection", guard, (_req, res) => {
  res.json({ current: { state: "Operational", port: null, baudrate: null, printerProfile: "_default" }, options: { ports: [], baudrates: [], printerProfiles: [{ id: "_default", name: "Cobblr" }] } });
});
// Cura's OctoPrint plugin polls these while its printer is chosen. Always
// "ready": what the printer is really doing is asked when a print is sent.
slicerHostRouter.get("/:target/api/printer", guard, (_req, res) => {
  res.json({ state: { text: "Operational", flags: { operational: true, ready: true, printing: false, paused: false, error: false, closedOrError: false } }, temperature: {}, sd: { ready: false } });
});
slicerHostRouter.get("/:target/api/job", guard, (_req, res) => {
  res.json({ state: "Operational", job: { file: { name: null } }, progress: { completion: null, printTime: null, printTimeLeft: null } });
});
slicerHostRouter.get("/:target/api/settings", guard, (_req, res) => {
  res.json({ feature: { sdSupport: false }, webcam: { webcamEnabled: false, streamUrl: "" }, plugins: {} });
});
slicerHostRouter.get("/:target/api/printerprofiles", guard, (_req, res) => {
  res.json({ profiles: {} });
});
slicerHostRouter.get("/:target/api/files", guard, (_req, res) => {
  res.json({ files: [] });
});
// UI-REACH: a slicer's wire, not a screen: it asks this with its key
// AI-REACH: exempt — the passive login a slicer makes with its key to learn its own name; it changes nothing
slicerHostRouter.post("/:target/api/login", guard, (_req, res) => {
  res.json({ name: "cobblr", active: true, user: true, admin: false });
});

/** A large plate with many copies runs to 300 MB of G-code. It is streamed to disk as it arrives, but the send to a printer holds it in memory. */
export const SLICER_MAX_BYTES = 320 * 1024 * 1024;
// machineFile: only sliced files are taken (checkUpload, by their bytes), so none is read as a document.
const upload = uploadOne({ noun: "print file", maxBytes: SLICER_MAX_BYTES, machineFile: true, leaveFree: 1024 ** 3 });

/** Today's allowance, taken before the body is read and given back once the upload is written down or refused. */
const allowance = (req: Request, res: Response, next: NextFunction): void => {
  reserve(req, res, next).catch(next);
};
async function reserve(req: Request, res: Response, next: NextFunction): Promise<void> {
  const keyId = (req as unknown as { session: { api_token_id: string } }).session.api_token_id;
  const bytes = Number(req.headers["content-length"]) || SLICER_MAX_BYTES;
  const taken = await reserveUpload(tenantDb(req), tenantContext(req).org.id, keyId, bytes);
  if ("refused" in taken) return void say(res, 429, taken.refused);
  res.once("close", taken.release);
  next();
}

// POST /:target/api/files/local — "Upload" and "Upload and print".
// UI-REACH: a slicer's wire; a person uploads on the print files page
// AI-REACH: exempt — a multipart upload of a sliced file's bytes, which the
// assistant does not hold; it gives the address and steps (digifab:slicer-setup)
slicerHostRouter.post(
  "/:target/api/files/local",
  guard,
  allowance,
  upload,
  asyncHandler(async (req, res) => {
    const file = uploadedFile(req);
    if (!file) return say(res, 400, "No file arrived. Send it as the multipart field 'file'.");
    const name = cleanUploadName(file.originalname);
    const kind = kindOfName(name);
    if (!kind) return say(res, 415, `Cobblr takes .gcode, .bgcode and .gcode.3mf from a slicer, not ${name}.`);
    const checked = await checkUpload(file.path, kind);
    if (!checked.ok) return say(res, 415, checked.reason);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const on = (v: unknown) => /^(true|1|yes|on)$/i.test(String(v ?? "").trim());
    const print = on(body.print);
    const orgId = tenantContext(req).org.id;
    const result = await receiveSlicerUpload(tenantDb(req), orgId, sessionUser(req)!.id, {
      file: { path: file.path, size: file.size, sha256: file.sha256, originalname: name, mimetype: file.mimetype },
      kind,
      sliced: checked.sliced,
      print,
      target: req.params.target!,
      keyId: (req as unknown as { session: { api_token_id: string } }).session.api_token_id,
      byName: (req as unknown as { session?: { display_name?: string } }).session?.display_name ?? null,
    });
    // A slicer shows a saved upload as success and nothing else, so anything that did not do what was asked is an error.
    if (result.outcome !== "filed" && result.outcome !== "started") return say(res, 409, result.message);
    const resource = `${req.baseUrl}/${req.params.target}/api/files/local/${encodeURIComponent(result.name)}`;
    res.setHeader("Location", resource);
    const started = result.outcome === "started";
    res.status(201).json({
      files: { local: { name: result.name, path: result.name, origin: "local", refs: { resource, download: resource } } },
      done: true,
      effectiveSelect: started || on(body.select),
      effectivePrint: started,
      // Not part of OctoPrint's answer.
      cobblr: { outcome: result.outcome, message: result.message, job_id: result.job_id },
    });
  }),
);
