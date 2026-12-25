// Declarative driver manifest — describes how to drive a REST machine
// manager (OctoPrint, Duet, Moonraker, …) as DATA, so a user installs a
// new driver without a platform deploy. The declarative engine
// (./declarative.ts) interprets one of these into a MachineDriver.
//
// Extract expressions (the `map`/`result` values):
//   "$.a.b.c"  — dot-path into the JSON response
//   "='lit'"   — a literal string
//   "={var}"   — a template var (fileId / jobId from the call args)
//
// Template vars (in `path` strings as `{var}`, and in `submit.body` string
// values as `{var}`): fileId, jobId, deviceId, tag, filename.
// See docs/modules/digifab-drivers.md.

import { z } from "zod";

const Extract = z.string().min(1);
/** One heater in a device read: the reading, and the setpoint when the manager reports one. */
const Heater = z.object({ actual: Extract, target: Extract.optional() });
/** A second word that wins over the first when `map` names it, and the words that go with it: Klipper shut down in a print
 *  still calls the print "paused"; only its `webhooks` object says "shutdown", and why. */
const StateOver = z.object({ from: Extract, map: z.record(z.string()), message: Extract.optional() });
const Method = z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]).default("GET");

export const DriverManifest = z.object({
  laser: z.object({
    firmware: z.enum(["grbl", "grbl-lpc", "grblhal", "fluidnc", "smoothieware", "marlin", "snapmaker", "forgefirm"]),
    settings: z.string(),
    command: z.string(),
    download: z.string(),
    homed: z.object({path:z.string(),pattern:z.string()}).optional(),
  }).optional(),
  /** Driver key — what a connection's `type` references. */
  id: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/),
  name: z.string().min(1).max(120),
  version: z.string().max(32).optional(),
  /** "rrf": a path that asks `rr_status` is answered from RepRapFirmware's
   *  object model when the board has one (rrf-object-model.ts). */
  objectModel: z.literal("rrf").optional(),
  /** Where the manager says what became of the last command, for one that answers HTTP 200 to a command it refuses (Duet's
   *  rr_reply). Read after every `submit` and command; `error` is a regular expression whose first group is the reason. */
  reply: z.object({ path: z.string(), error: z.string() }).optional(),
  /** Header auth: send `header: <prefix?><connection field `from`>`. The
   *  optional `prefix` is prepended to the stored value — e.g. "Bearer " so a
   *  Home Assistant long-lived token goes out as `Authorization: Bearer <tok>`
   *  while the user only pastes the raw token. */
  auth: z
    .object({
      kind: z.literal("header"),
      header: z.string(),
      from: z.enum(["apiKey", "username", "password"]),
      prefix: z.string().optional(),
    })
    .nullable()
    .optional(),
  /** Whether this manager supports print-file routing (most don't). */
  routing: z.boolean().optional(),
  test: z.object({ method: Method, path: z.string() }),
  listDevices: z.object({
    method: Method,
    path: z.string(),
    /** "single" = the response IS one device; "array" = a list at arrayPath. */
    result: z.enum(["single", "array"]).default("array"),
    arrayPath: z.string().optional(),
    /** `state` is an extract, or `{ from, map }` to translate the manager's
     *  word into one the fleet reads (Klipper's `print_stats.state`, Duet's
     *  one-letter status). An unmapped word passes through unchanged. */
    map: z.object({
      id: Extract, name: Extract, state: z.union([Extract, z.object({ from: Extract, map: z.record(z.string()), over: StateOver.optional() })]).optional(), enabled: Extract.optional(),
      /** Live temperatures, °C: where the reading (and the setpoint) is in the same response. */
      temps: z.object({ nozzle: Heater.optional(), bed: Heater.optional(), chamber: Heater.optional() }).optional(),
      /** How far the current print is, read while the device prints or is paused; `progressScale` as for status. */
      progress: Extract.optional(),
      progressScale: z.union([z.literal(1), z.literal(100)]).optional(),
      /** Seconds left on the current print, when the manager estimates it. */
      remainingSec: Extract.optional(),
    }),
  }),
  /** OPTIONAL — where a single-device manager says what it runs, read once an
   *  hour (never on the fleet poll). Each probe is one GET; a later probe fills
   *  only what an earlier one left empty. A `json` probe's map values are
   *  extracts; a `text` probe's are a regular expression whose first group is
   *  the value (or a `='literal'`), for a controller that answers in plain text
   *  (GRBL's `$I`). */
  versions: z.array(z.object({
    method: Method,
    path: z.string(),
    format: z.enum(["json", "text"]).default("json"),
    map: z.object({ firmware: Extract.optional(), software: Extract.optional(), controller: Extract.optional(), model: Extract.optional() }),
  })).max(4).optional(),
  /** OPTIONAL — where a single-device manager says its camera is, read at most
   *  every few minutes (never on each fleet poll). Each probe is one GET, tried
   *  in turn until one names a camera; `arrayPath` when the answer is a list,
   *  whose first row not `enabled: false` is the camera. `snapshot` (a still)
   *  is preferred over `stream` (MJPEG); either may be absolute or relative.
   *  `relativeTo: "host"` resolves a relative address against the manager's
   *  host on its default port (Moonraker answers on 7125 while its web front end
   *  serves the camera on 80); "base" against the manager's own address. A
   *  camera named on the loopback address is moved to the manager's host, since
   *  that is where it is. */
  camera: z.array(z.object({
    method: Method,
    path: z.string(),
    arrayPath: z.string().optional(),
    snapshot: Extract.optional(),
    stream: Extract.optional(),
    enabled: Extract.optional(),
    relativeTo: z.enum(["base", "host"]).default("base"),
  }).refine((c) => c.snapshot || c.stream, "a camera needs a snapshot or a stream")).min(1).max(3).optional(),
  upload: z.object({
    method: Method,
    path: z.string(),
    /** How the file bytes are sent. "multipart" (default): a form part named
     *  `fileField`. "raw": the file bytes ARE the request body (Duet
     *  rr_upload, PrusaLink PUT) — `fileField` is then ignored and the
     *  filename usually goes in the path via {filename}. */
    body: z.enum(["multipart", "raw"]).default("multipart"),
    /** multipart field name for the file (body="multipart" only). */
    fileField: z.string().default("file"),
    /** Content-Type for body="raw" (default application/octet-stream). */
    contentType: z.string().optional(),
    result: z.object({ fileId: Extract }),
  }).optional(),
  submit: z.object({
    method: Method,
    path: z.string(),
    body: z.record(z.unknown()).optional(),
    result: z.object({ jobId: Extract, queued: Extract.optional() }),
  }).optional(),
  status: z.object({
    method: Method,
    path: z.string(),
    /** How to read the status response. "json" (default): `from`/`progress`
     *  are JSON-path/extract exprs. "text": the body is plain text (e.g. a
     *  GRBL `<Idle|MPos:..>` report) and `from`/`progress` are REGEXES whose
     *  first capture group is the value. */
    parse: z.enum(["json", "text"]).default("json"),
    result: z.object({
      state: z.object({ from: Extract, map: z.record(z.string()), over: StateOver.optional() }),
      progress: Extract.optional(),
      /** What the progress number counts to: 100 (a percent, OctoPrint) or 1
       *  (a fraction, Moonraker). Omitted, a value above 1 reads as a percent,
       *  which misreads a percent at exactly 1 as a finished print. */
      progressScale: z.union([z.literal(1), z.literal(100)]).optional(),
      /** The printer's own words about an error or a stop, so a failed job
       *  says why ("Thermal runaway") rather than just "failed". */
      message: Extract.optional(),
      /** The file the printer is printing, so a print started at the machine is never followed, finished and charged as
       *  Cobblr's. A manager that cannot say it states why in `fileUnknown` (every catalog printer has one or the other:
       *  another-print-on-the-printer-is-never-tracked-as-ours.test.ts). */
      file: Extract.optional(),
      fileUnknown: z.string().max(200).optional(),
    }),
  }).optional(),
  /** OPTIONAL — the ACTUATOR shape. Maps a command NAME to an outbound HTTP
   *  request. `{param}` placeholders in `path` + in `body` string-values are
   *  filled from the command's params (the wire's per-entity args). No file, no
   *  job — fire and ack. A manifest may carry commands ALONGSIDE the fabrication
   *  sections, or commands-only (omit upload/submit/status) for a pure actuator. */
  commands: z
    .record(
      z.object({
        method: Method,
        path: z.string(),
        body: z.record(z.unknown()).optional(),
        /** Read a value from the manager first and template it into `path` and
         *  `body`: PrusaLink stops a print by its own job number
         *  (`DELETE /api/v1/job/{jobNum}`), which only `GET /api/v1/job` knows. */
        resolve: z.object({ method: Method, path: z.string(), vars: z.record(Extract) }).optional(),
        /** Bring the machine into a state first: a Duet refuses to cancel a print that is not paused. While the state read
         *  at `state` is one of `when`, `path` is sent once and the command waits until the state is one of `until`. */
        first: z.object({
          method: Method, path: z.string(),
          state: z.object({ method: Method, path: z.string(), from: Extract }),
          when: z.array(z.string()).min(1), until: z.array(z.string()).min(1),
          /** What to tell a person when it never gets there. */
          otherwise: z.string(),
        }).optional(),
      }),
    )
    .optional(),
});

export type DriverManifest = z.infer<typeof DriverManifest>;
