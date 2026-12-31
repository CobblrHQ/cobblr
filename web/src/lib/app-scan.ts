// `cobblr.scan()` (#10299): an app asks for one thing to be shown to the camera, and gets back what it was. The
// Player opens the camera over the app; the app's own code never has it, and never gets a picture.
import { productName } from "@cobblr/platform-web/product-name";
import { ApiError, api, type ScanResolveOutcome } from "./api";
import { classifyScanPayload } from "./scanPayload";

export interface AppScanAsk {
  /** The kinds of record the app wants ("filament:item"); empty takes any. */
  kinds: string[];
  /** The app's own words, shown as a quotation. */
  prompt: string | null;
}

export type AppScanAnswer =
  | { status: "record"; record: { kind: string; id: string; title: string } }
  | { status: "code"; code: string }
  | { status: "cancelled" };

const KIND = /^[a-z0-9][a-z0-9_-]*:[a-z0-9][a-z0-9_-]*$/;
const MAX_KINDS = 12;
const MAX_PROMPT = 140;
const MAX_CODE = 2_000;

/** What the app asked, checked: it is an untrusted page's message. */
export function readScanAsk(args: unknown): { ok: true; ask: AppScanAsk } | { ok: false; error: string } {
  const a = (args ?? {}) as { kinds?: unknown; prompt?: unknown };
  if (typeof a !== "object" || Array.isArray(a)) return { ok: false, error: "scan takes { kinds, prompt }" };
  const kinds: unknown = a.kinds ?? [];
  const words: unknown = a.prompt ?? "";
  if (!Array.isArray(kinds) || kinds.length > MAX_KINDS || kinds.some((k) => typeof k !== "string" || !KIND.test(k)))
    return { ok: false, error: 'kinds is a list of record kinds, like ["filament:item"]' };
  if (typeof words !== "string") return { ok: false, error: "prompt is a sentence" };
  const prompt = words.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  if (prompt.length > MAX_PROMPT) return { ok: false, error: `prompt is at most ${MAX_PROMPT} characters` };
  return { ok: true, ask: { kinds: kinds as string[], prompt: prompt || null } };
}

// A question on the screen lets an app's scan open by itself: whoever it asks is standing there. Whatever shows a
// question holds it here for as long as it is up.
let standing = 0;
export function standQuestion(): () => void {
  standing += 1;
  let up = true;
  return () => {
    if (up) standing -= 1;
    up = false;
  };
}

/** After the person closed the sheet, their press on it still counts as a tap for the browser: not as one for the app. */
const CLOSED_FOR_MS = 6_000;
let closedByHandAt = -Infinity;
export function scanClosedByHand(now = Date.now()): void {
  closedByHandAt = now;
}

export type ScanDoor = "open" | "ask" | "refuse";
/** May the camera start? A wall screen must never film by itself, so somebody tapped just now or a question stands.
 *  `ask`: the browser can't tell, or the tap was ours, so the sheet opens with a button and the camera waits for it. */
export function scanDoor(activation: { isActive: boolean } | undefined, now = Date.now()): ScanDoor {
  if (standing > 0) return "open";
  if (!activation) return "ask";
  if (!activation.isActive) return "refuse";
  return now - closedByHandAt < CLOSED_FOR_MS ? "ask" : "open";
}

export interface ScanChoice {
  kind: string;
  id: string;
  title: string;
}
export type ScanMatch =
  | { is: "answer"; answer: AppScanAnswer }
  /** Several records carry this code: only the person holding it knows which. */
  | { is: "several"; choices: ScanChoice[]; more: boolean }
  /** Nothing the app may have, said to the person, who shows another. */
  | { is: "not_this"; sentence: string }
  | { is: "ignored" };

const notThis = (sentence: string): ScanMatch => ({ is: "not_this", sentence });
const noAnswer = () => notThis(`${productName()} did not answer. Take it away and show it again.`);

/** What a code read for an app names, as the person using the app may read it. */
export async function matchScan(slug: string, raw: string, kinds: readonly string[], origins: readonly string[]): Promise<ScanMatch> {
  const p = classifyScanPayload(raw, origins);
  switch (p.kind) {
    case "empty":
    case "own-link":
      return { is: "ignored" };
    // A page here can be a pairing or an invite link: its address is never handed to an app.
    case "own-route":
      return notThis("That is a link to a page here, not a label on a thing. Show the thing's own label.");
    case "cobblr-qr": {
      const r = await api.resolveQrToken(p.token);
      if (!r) return notThis("That label did not open anything. Show it again, or show another.");
      if (!r.entity_kind || !r.entity_id || (r.org_slug && r.org_slug !== slug)) return notThis("That label does not belong to a record in this workspace.");
      return oneOf(slug, [{ kind: r.entity_kind, id: r.entity_id }], kinds, false);
    }
    default: {
      const code = raw.trim().slice(0, MAX_CODE);
      const bare: ScanMatch = { is: "answer", answer: { status: "code", code } };
      let out: ScanResolveOutcome;
      try {
        out = await api.scanResolveExternal(slug, code, { unscoped: true });
      } catch (e) {
        // A person who may not look codes up still hands over the code they are holding.
        return e instanceof ApiError && [400, 403, 404, 409].includes(e.status) ? bare : noAnswer();
      }
      if (out.outcome === "resolved") return oneOf(slug, [{ kind: out.entity_kind, id: out.entity_id }], kinds, false);
      if (out.outcome === "ambiguous") return oneOf(slug, out.candidates.map((c) => ({ kind: c.entity_kind, id: c.entity_id })), kinds, out.truncated);
      return bare;
    }
  }
}

/** The records a code names, read as this person: the one the app gets, the few to pick from, or why it gets none. */
async function oneOf(slug: string, found: readonly { kind: string; id: string }[], kinds: readonly string[], more: boolean): Promise<ScanMatch> {
  let failed = false;
  const read = await Promise.all(found.map(async (f) => {
    try {
      const record = await api.lookupEntity(slug, f.kind, f.id);
      return { ...f, title: record.title, instance: record.instance ?? null };
    } catch (e) {
      if (!(e instanceof ApiError) || ![401, 403, 404].includes(e.status)) failed = true;
      return null;
    }
  }));
  if (failed) return noAnswer();
  const open = read.filter((r) => r !== null);
  if (open.length === 0) return notThis("That record is not open to you.");
  const choices: ScanChoice[] = [];
  for (const r of open) {
    const kind = kindAsked(r, kinds);
    if (kind) choices.push({ kind, id: r.id, title: r.title });
  }
  if (choices.length === 0) return notThis(`${open.length === 1 ? `That is ${open[0]!.title}` : "That is something else"}, not what this app asked for. Show another.`);
  if (choices.length > 1 || more) return { is: "several", choices, more };
  return { is: "answer", answer: { status: "record", record: choices[0]! } };
}

/** The kind the app asked for that this record is. A label may name a spool by its module's kind (inventory:part),
 *  while the app asks for its collection's (filament:item): both are the same record. */
function kindAsked(r: { kind: string; instance: string | null }, kinds: readonly string[]): string | null {
  if (kinds.length === 0 || kinds.includes(r.kind)) return r.kind;
  const own = r.instance ? `${r.instance}:item` : null;
  return own && kinds.includes(own) ? own : null;
}
