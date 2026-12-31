// Capability scopes for API tokens. A token minted with a non-empty `scopes`
// array is DENY-by-default: requireAuth clamps it to the union of the route
// allowlists for those scopes, so a "feedback:triage" token can ONLY hit the
// feedback queue — never token minting, tenant data, or any other admin
// surface, even though it carries the (possibly super-admin) user's identity.
//
// This mirrors the H1 Tier-B app-token clamp (`appTokenPathAllowed` in
// middleware.ts): the boundary lives server-side, not just in the client.
//
// Adding a scope: append a TokenScopeDef with tight [method, path-regex] rules.
// Paths are relative to /api/v1 (no host, no /api/v1 prefix, no query, no
// trailing slash). Keep rules as narrow as the use-case — broad rules defeat
// the point.

import { isStationQrScope, stationQrScopeAllows } from "@cobblr/platform-contract/station-screen";

export interface TokenScopeDef {
  key: string;
  label: string;
  description: string;
  /** Allow rules: [HTTP method, regex tested against the /api/v1-relative path]. */
  allow: Array<[string, RegExp]>;
  /** Where a person makes a token with this scope (#5842): the personal Mint
   *  token form (Configuration > API tokens), the operator's scoped fleet, or
   *  somewhere else that says why it is not on either form. A scope the API
   *  accepts and no screen offers is a scope nobody can get. */
  offeredIn: "personal" | "operator" | { elsewhere: string };
  /** A key with this scope is made for one workspace and reaches no other. */
  heldToWorkspace?: true;
}

export const TOKEN_SCOPES: TokenScopeDef[] = [
  {
    key: "devices:edge",
    label: "Edge bridge",
    description:
      "Let an on-site edge bridge dial in and relay machine commands for this " +
      "workspace (register / poll / respond / status) and self-update its own code " +
      "(release). No other access — safe to hand to a bridge running on a Pi/NAS/mini-PC.",
    offeredIn: { elsewhere: "the bridge setup on Configuration > Devices > Bridges mints it for the one bridge being set up" },
    allow: [
      // The generic kernel wire (canonical since the edge surface moved out of
      // digifab) AND the historic digifab alias — field bridges installed
      // before the move keep polling + self-updating without a reinstall.
      ["POST", /^\/orgs\/[^/]+\/edge\/(register|respond)$/],
      ["GET", /^\/orgs\/[^/]+\/edge\/(poll|status|release|release\/bundle|release\/loader)$/],
      ["POST", /^\/orgs\/[^/]+\/modules\/digifab\/edge\/(register|respond)$/],
      // poll/status + the self-update endpoints the loader fetches (release + its bundle).
      ["GET", /^\/orgs\/[^/]+\/modules\/digifab\/edge\/(poll|status|release|release\/bundle)$/],
      // Files through the bridge: fetch one Cobblr is sending (GET, with
      // Range to resume), ask how much of one Cobblr already holds (HEAD), and
      // deliver one (PUT). The id is a blob of THIS bridge's channel.
      ["GET", /^\/orgs\/[^/]+\/(modules\/digifab\/)?edge\/blobs\/[0-9a-f-]{36}$/],
      ["HEAD", /^\/orgs\/[^/]+\/(modules\/digifab\/)?edge\/blobs\/[0-9a-f-]{36}$/],
      ["PUT", /^\/orgs\/[^/]+\/(modules\/digifab\/)?edge\/blobs\/[0-9a-f-]{36}$/],
    ],
  },
  {
    key: "slicer:upload",
    label: "Print from your slicer",
    description:
      "Let a slicer (OrcaSlicer, PrusaSlicer, Cura) connect to this workspace as an OctoPrint server: test the " +
      "connection and send sliced files, printing them if you have the right to start a print. No other access.",
    offeredIn: { elsewhere: "the Print from your slicer card on a printer's page and on the farm page makes it for that workspace" },
    heldToWorkspace: true,
    allow: [
      ["GET", /^\/orgs\/[^/]+\/modules\/[^/]+\/slicer-host\/[^/]+\/api\/(version|server|connection|printer|job|settings|printerprofiles|files)$/],
      ["POST", /^\/orgs\/[^/]+\/modules\/[^/]+\/slicer-host\/[^/]+\/api\/(login|files\/local)$/],
    ],
  },
  {
    key: "vault",
    label: "Vault",
    description:
      "List your Vault folders and put in or take out documents in the ones whose list names you. " +
      "The Vault opens to a token only with this scope; a token without it, scoped or not, is refused there.",
    offeredIn: "personal",
    allow: [
      ["GET", /^\/orgs\/[^/]+\/vault\/(folders|record-documents)$/],
      ["POST", /^\/orgs\/[^/]+\/vault\/folders$/],
      ["GET", /^\/orgs\/[^/]+\/vault\/folders\/[0-9a-f-]{36}(\/history)?$/],
      ["POST", /^\/orgs\/[^/]+\/vault\/folders\/[0-9a-f-]{36}\/files$/],
      ["GET", /^\/orgs\/[^/]+\/vault\/files\/[0-9a-f-]{36}\/download$/],
    ],
  },
  {
    key: "printers:pictures",
    label: "printer pictures",
    description: "See the printers' latest pictures. Nothing else.",
    offeredIn: "personal",
    allow: [
      ["GET", /^\/orgs\/[^/]+\/modules\/digifab\/fleet\/printers$/],
      ["GET", /^\/orgs\/[^/]+\/modules\/digifab\/fleet\/[^/]+\/[^/]+\/picture$/],
    ],
  },
  {
    key: "feedback:triage",
    label: "Feedback triage",
    description:
      "Read the platform feedback queue and resolve / notify reporters. Nothing else.",
    offeredIn: "operator",
    allow: [
      ["GET", /^\/super-admin\/feedback(\/.*)?$/],
      ["PATCH", /^\/super-admin\/feedback\/[^/]+$/],
      // Post the card of an item filed while Discord was off.
      ["POST", /^\/super-admin\/feedback\/[^/]+\/announce$/],
      // Close several items at once with ONE combined reporter email/notif.
      ["POST", /^\/super-admin\/feedback\/batch-resolve$/],
    ],
  },
  {
    key: "desktop:publish",
    label: "Publish a desktop release",
    description: "Publish a release to the desktop update feed (POST /desktop/publish). Nothing else.",
    offeredIn: "operator",
    allow: [["POST", /^\/desktop\/publish$/]],
  },
  {
    key: "ops:read",
    label: "Operator read-only",
    description:
      "Read the operator dashboards - overview counts, product metrics and sign-ups by source. No tenant " +
      "data, no writes, nothing else. For a cross-instance ops console that reports on " +
      "several deployments at once.",
    // GET only, and only the two aggregate surfaces. Deliberately NOT /workspaces,
    // /users or /activity: a token that leaves one deployment to be read by another
    // process should carry as little of other people's data as the job allows, and the
    // job is counts and trends.
    offeredIn: "operator",
    allow: [
      ["GET", /^\/super-admin\/overview$/],
      ["GET", /^\/super-admin\/product-metrics$/],
      // Usage in the last 1, 7 and 30 days: counts, never a row.
      ["GET", /^\/super-admin\/usage-stats$/],
      // What each route costs (#5424): distributions per route, never a workspace.
      ["GET", /^\/super-admin\/compute-stats$/],
      // Sign-ups per source per day. Counts only: the route leaves out the
      // per-account rows for any token (routes/super-admin.ts).
      ["GET", /^\/super-admin\/signups$/],
    ],
  },
  {
    key: "scan:eval",
    label: "Scan eval harness",
    description:
      "Run the matchmaker prompt-eval endpoint + read/prune captured eval cases " +
      "(scan-eval, scan-eval-cases). No other admin surface.",
    offeredIn: "operator",
    allow: [
      ["POST", /^\/super-admin\/scan-eval$/],
      ["GET", /^\/super-admin\/scan-eval-cases$/],
      ["DELETE", /^\/super-admin\/scan-eval-cases\/[^/]+\/[^/]+$/],
    ],
  },
  {
    key: "authoring:eval",
    label: "Bundle-authoring eval harness",
    description:
      "Run the bundle-authoring prompt-eval endpoint (POST /super-admin/authoring-eval). " +
      "No DB writes, no other admin surface.",
    offeredIn: "operator",
    allow: [["POST", /^\/super-admin\/authoring-eval$/]],
  },
  {
    key: "discord:interactions",
    label: "Discord button presses (Discord bot)",
    description:
      "Forward a button press from a Cobblr notification DM so the API can " +
      "resolve it. Carries no authority of its own: the API reads the action " +
      "from the stored notification and checks the presser owns it, so this " +
      "scope cannot act on anything the token holder chooses.",
    offeredIn: "operator",
    allow: [["POST", /^\/discord\/interactions\/forwarded$/]],
  },
  {
    key: "feedback:ingest",
    label: "Feedback ingest (Discord bot)",
    description:
      "Submit a feedback ticket + append follow-up messages from an external " +
      "channel (the Discord support bot), and resolve a ticket when the reporter " +
      "clicks the bot's 'close' button. Can ONLY create/append/close-own — never " +
      "read or triage.",
    offeredIn: "operator",
    allow: [
      ["POST", /^\/super-admin\/feedback\/ingest$/],
      ["POST", /^\/super-admin\/feedback\/append$/],
      ["POST", /^\/super-admin\/feedback\/append-dm$/],
      ["POST", /^\/super-admin\/feedback\/resolve-by-thread$/],
    ],
  },
  {
    key: "waitlist:ingest",
    label: "Waitlist ingest (marketing site)",
    description:
      "Submit a waitlist signup from the marketing site's form (the cobblr.xyz " +
      "Pages Function). Can ONLY create signups — never read, approve, or dismiss.",
    offeredIn: "operator",
    allow: [["POST", /^\/super-admin\/waitlist\/ingest$/]],
  },
  {
    key: "waitlist:approve",
    label: "Waitlist approve (Discord admin bot)",
    description:
      "Approve or dismiss a waitlist signup from the Discord admin channel's " +
      "button — minting the signup invite + welcome email exactly like the web " +
      "Approve. Can ONLY approve / dismiss an existing signup — never read tenant " +
      "data, mint tokens, or any other admin surface.",
    offeredIn: "operator",
    allow: [
      ["POST", /^\/super-admin\/waitlist\/[^/]+\/approve$/],
      ["POST", /^\/super-admin\/waitlist\/[^/]+\/dismiss$/],
    ],
  },
  {
    key: "drive:control",
    label: "Browser driving (Claude / MCP)",
    description:
      "Drive the user's own open Cobblr tab — open the driver stream, request a " +
      "window, and navigate it. Gated further by the user's per-workspace drive " +
      "grant (off by default). Never reads or writes workspace data.",
    offeredIn: "operator",
    allow: [
      ["GET", /^\/orgs\/[^/]+\/drive\/driver\/stream$/],
      ["POST", /^\/orgs\/[^/]+\/drive\/driver\/request$/],
      ["POST", /^\/orgs\/[^/]+\/drive\/driver\/navigate$/],
      ["POST", /^\/orgs\/[^/]+\/drive\/driver\/present$/],
      ["GET", /^\/orgs\/[^/]+\/drive\/driver\/observe$/],
      ["GET", /^\/orgs\/[^/]+\/drive\/status$/],
    ],
  },
  {
    key: "announce:post",
    label: "Post announcements & notices",
    description:
      "Post bundle / feature updates to the public announcement channels, and send targeted breaking-change notices to affected workspace members. Read-only on the settings; can't reconfigure channels.",
    offeredIn: "operator",
    allow: [
      ["GET", /^\/super-admin\/announce-settings$/],
      ["POST", /^\/super-admin\/announce$/],
      // Targeted "advise affected users of a breaking change" notices.
      ["POST", /^\/super-admin\/notices$/],
    ],
  },
  {
    key: "instances:rehome",
    label: "Re-home a collection onto Records",
    description:
      "Move ONE named collection from the assets module onto the Records substrate " +
      "(ids preserved, attachments + tags follow, borrowed field values fold into the " +
      "record). ONLY that operation — cannot read tenant data, mint tokens, or touch " +
      "any other admin surface. The operation is itself idempotent and rolls back whole.",
    offeredIn: "operator",
    allow: [["POST", /^\/super-admin\/rehome-instance$/]],
  },
];

const BY_KEY = new Map(TOKEN_SCOPES.map((s) => [s.key, s] as const));

// ── Parameterized record-data scopes ─────────────────────────────────────────
// A `records:<target>:<action>` scope is generated on the fly — there's one per
// workspace record kind, so unlike the static defs above we can't enumerate
// them. `<target>` names a kind the way the entity-kind registry routes it:
//   - `<instance>`            → an instance kind at /instances/<instance>/items
//   - `<module>/<collection>` → a module kind at /modules/<module>/<collection>
//   - `*`                     → any record, either family
// `<action>` is read | create | write | delete (write ⊇ create + update). The
// frontend derives the target from a kind's own module_name + endpoints (the
// same registry it lists), so scope and snippet always address the same route.
// Deny-by-default, enforced HERE server-side — the mint UI is never the boundary.
const SEG = "[a-z0-9][a-z0-9_-]{0,62}";
const RECORD_SCOPE_RE = new RegExp(`^records:(\\*|${SEG}(?:/${SEG})?):(read|create|write|delete)$`);

export function isRecordScope(key: string): boolean {
  return RECORD_SCOPE_RE.test(key);
}

// The module collections that hold registered record kinds ("core-locations/locations"):
// `records:*` reaches these and no other module route (a connector, an AI
// provider setting). Nothing known yet means no module route at all.
let recordCollections: ReadonlySet<string> = new Set();
export function setRecordCollections(collections: Iterable<string>): void {
  recordCollections = new Set(collections);
}
const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The path base a target clamps to (no `^`/`$`; the collection route itself). */
function recordScopeBase(target: string): string {
  if (target === "*") {
    const mods = [...recordCollections].map((c) => reEscape(c)).join("|");
    return `/orgs/[^/]+/(?:instances/[^/]+/items${mods ? `|modules/(?:${mods})` : ""})`;
  }
  if (target.includes("/")) {
    const [mod, coll] = target.split("/");
    return `/orgs/[^/]+/modules/${mod}/${coll}`;
  }
  return `/orgs/[^/]+/instances/${target}/items`;
}

/** Does one records:<target>:<action> scope permit this method + path? */
function recordScopeAllows(key: string, method: string, rel: string): boolean {
  const m = RECORD_SCOPE_RE.exec(key);
  if (!m) return false;
  const base = recordScopeBase(m[1]!); // RE already limits target to safe segments
  const action = m[2];
  const collection = new RegExp(`^${base}$`);
  const item = new RegExp(`^${base}/[^/]+$`);
  const allow: Array<[string, RegExp]> =
    action === "read"
      ? [["GET", collection], ["GET", item]]
      : action === "create"
        ? [["POST", collection]]
        : action === "write"
          ? [["POST", collection], ["PATCH", item]] // create + update
          : [["DELETE", item]]; // delete
  return allow.some(([mm, re]) => mm === method && re.test(rel));
}

// ── A station's device: station:<address> (#4640) ─────────────────────────
// Minted only by approving a tablet (platform/station-devices.ts), never from
// the token screen (sanitizeScopes keeps it out). It reaches that one
// station's own routes, the scan intake and the inbox card the station shows
// for a new thing (which is the scan inbox's own card, so it needs the same
// reads: places, files, the menu, the AI's availability), and nothing else:
// not another station, not the scan rules, not an export, not a collection's
// own routes. Which records it may count is the station's own rule
// (core-scan's station routes check its collections).
const STATION_SCOPE_RE = /^station:([a-z0-9][a-z0-9-]{0,39})$/;

export function isStationScope(key: string): boolean {
  return STATION_SCOPE_RE.test(key);
}

const ORG = "/orgs/[^/]+";
const STATION_SHARED: Array<[string, RegExp]> = [
  // The scan inbox, as the station's new-thing card uses it.
  ...["GET", "POST", "PATCH", "DELETE"].map(
    (m) => [m, new RegExp(`^${ORG}/modules/core-scan/(?!qr-rules|export|stations)[a-z0-9-]+(/.*)?$`)] as [string, RegExp],
  ),
  ["GET", new RegExp(`^${ORG}/modules/core-locations/[a-z0-9-]+(/.*)?$`)],
  ["POST", new RegExp(`^${ORG}/modules/core-locations/locations$`)],
  ["GET", new RegExp(`^${ORG}/modules/core-files/files(/.*)?$`)],
  ["POST", new RegExp(`^${ORG}/modules/core-files/files$`)],
  ["GET", new RegExp(`^${ORG}/(modules|ai-status|ai-chain|entity-kind-overrides|entity-kinds|quickstart/bundle-menu)$`)],
  ["POST", new RegExp(`^${ORG}/approval-requests/describe$`)],
  // The printer room (#10292): what is asked, the machines, and an answer. Which
  // answers this screen may give is the owner's setting (routes/room.ts).
  ["GET", new RegExp(`^${ORG}/room(/machines|/stream-ticket)?$`)],
  ["POST", new RegExp(`^${ORG}/room/(questions|approvals)/[0-9a-fA-F-]{36}/answer$`)],
  ["GET", /^\/qr\/[^/]+(\/[^/]+)?$/],
  ["GET", /^\/me$/],
];

// ── A station's kitchen QR: station-qr:<address> (#5353) ─────────────────
// The rule lives in the platform contract, beside stationQrMay, so the phone's
// own page can be held to it in its tests (#8070).
export { isStationQrScope };

function stationScopeAllows(key: string, method: string, rel: string): boolean {
  const address = STATION_SCOPE_RE.exec(key)?.[1];
  if (!address) return false;
  if (new RegExp(`^${ORG}/modules/core-scan/stations/screens/${address}(/[a-z0-9-]+)*$`).test(rel)) return true;
  // Who's working at this station (#8845): its crew, and the pick and its end.
  if (method === "GET" && new RegExp(`^${ORG}/station-devices/crew/${address}$`).test(rel)) return true;
  if ((method === "POST" || method === "DELETE") && new RegExp(`^${ORG}/station-devices/crew/${address}/pick$`).test(rel)) return true;
  return STATION_SHARED.some(([m, re]) => m === method && re.test(rel));
}

/** Public, secret-free view for the mint UI. */
export function listScopeChoices(): Array<{ key: string; label: string; description: string; offered_in: "personal" | "operator" | "elsewhere"; elsewhere?: string }> {
  return TOKEN_SCOPES.map(({ key, label, description, offeredIn }) =>
    typeof offeredIn === "string" ? { key, label, description, offered_in: offeredIn } : { key, label, description, offered_in: "elsewhere" as const, elsewhere: offeredIn.elsewhere },
  );
}

/** Keep only keys we actually know about (drop typos / removed scopes). Static
 *  keys must be in BY_KEY; record scopes must match the parameterized grammar. */
export function sanitizeScopes(scopes: string[]): string[] {
  return [...new Set(scopes.filter((s) => BY_KEY.has(s) || SLICER_KEY.test(s) || isRecordScope(s)))];
}

/** A slicer's key names the one address it works at: "slicer:upload:farm", or one printer's machine id. */
const SLICER_KEY = /^slicer:upload:(farm|[0-9a-f-]{36})$/;
export const isSlicerScope = (s: string): boolean => s === "slicer:upload" || s.startsWith("slicer:upload:");

/** A slicer's key is made on its own: never beside another scope, and always for one address. */
export function slicerKeyRefusal(scopes: string[]): string | null {
  if (!scopes.some(isSlicerScope)) return null;
  if (scopes.length !== 1) return "A slicer's key is made on its own, with nothing else on it. No token was created.";
  return SLICER_KEY.test(scopes[0]!) ? null : "A slicer's key is made for one printer or for the farm address. Make it on the Print from your slicer card. No token was created.";
}

/** Every one of these scopes is for a key held to one workspace. */
export function scopesHeldToWorkspace(scopes: string[]): boolean {
  return scopes.length > 0 && scopes.every((s) => BY_KEY.get(isSlicerScope(s) ? "slicer:upload" : s)?.heldToWorkspace === true);
}

const SLICER_DOOR = /^\/api\/v1\/orgs\/[^/]+\/modules\/[^/]+\/slicer-host\/[^/]+\/api\//i;

/** A slicer sends its key as X-Api-Key. It is read as a bearer key at a slicer's
 *  door and nowhere else, and only from the header: never from the address. */
export function slicerKeyHeader(originalUrl: string, xApiKey: unknown): string | undefined {
  if (typeof xApiKey !== "string" || !xApiKey.startsWith("cbt_")) return undefined;
  return SLICER_DOOR.test(originalUrl.split("?")[0] ?? "") ? `Bearer ${xApiKey.trim()}` : undefined;
}

/** /api/v1-relative path: no query, no trailing slash, prefix stripped. */
function relPath(originalUrl: string): string {
  const path = (originalUrl.split("?")[0] ?? "").replace(/\/+$/, "") || "/";
  return path.replace(/^\/api\/v1/, "") || "/";
}

/**
 * For a SCOPED token: does ANY of its scopes allow this request?
 * Deny-by-default — unknown scope keys contribute nothing, and a token with
 * scopes that match no rule is denied. Never call this for an UNSCOPED token
 * (null/empty scopes) — those are unrestricted and skip the clamp entirely.
 */
export function tokenScopeAllows(scopes: string[], method: string, originalUrl: string): boolean {
  const rel = relPath(originalUrl);
  if (rel.includes("..")) return false;
  // A key that carries a slicer scope beside anything else reaches nothing: it was not made by the door that makes them.
  if (scopes.some(isSlicerScope)) {
    const target = scopes.length === 1 ? SLICER_KEY.exec(scopes[0]!)?.[1] : undefined;
    if (!target) return false;
    const own = new RegExp(`^/orgs/[^/]+/modules/[^/]+/slicer-host/${target}/`);
    return own.test(rel) && BY_KEY.get("slicer:upload")!.allow.some(([m, re]) => m === method && re.test(rel));
  }
  for (const key of scopes) {
    if (isRecordScope(key)) {
      if (recordScopeAllows(key, method, rel)) return true;
      continue;
    }
    if (isStationScope(key)) {
      if (stationScopeAllows(key, method, rel)) return true;
      continue;
    }
    if (isStationQrScope(key)) {
      if (stationQrScopeAllows(key, method, rel)) return true;
      continue;
    }
    const def = BY_KEY.get(key);
    if (!def) continue;
    for (const [m, re] of def.allow) {
      if (m === method && re.test(rel)) return true;
    }
  }
  return false;
}
