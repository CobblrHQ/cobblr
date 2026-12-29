import { sendDeviceNotice } from "../../../device-notice.js";
import { noticeTiming } from "../../../notice-timing.js";
// One request for every printer whose camera needs its owner (#10032).
//
// A Bambu printer's camera is found only once its LAN address and access code are stored, and a code is
// typed by a person: never by an assistant, never written to a log, a notice or this table. So the farm asks
// ONCE, for every printer waiting, in one sentence, and the notice opens one form (the farm page) with all of
// them. It is asked when a printer joins and when a print starts unwatched, and a print starting again changes
// nothing: a printer is asked about once, and only a printer that joins later asks again.
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "../../../db.js";
import { addressRequestsReady } from "./address-wait.js";
import { ADDRESS_NEEDED_NOTE, CODE_NEEDED_NOTE, LAN_ACCESS_NEEDED_NOTE } from "./find-camera.js";

export const CAMERA_ACCESS_EVENT = "digifab.camera.access";
export const CAMERA_ACCESS_LINK = "/digifab?camera-access=1";

/** What Cobblr really lacks for a printer's camera: its access code, its address on the network, or both. */
export type Lacks = "code" | "address" | "both";
export interface WaitingPrinter { connection_id: string; device_id: string; name: string; lacks: Lacks }
const NOTES = [LAN_ACCESS_NEEDED_NOTE, CODE_NEEDED_NOTE, ADDRESS_NEEDED_NOTE];
const lacksOf = (note: string | null): Lacks => (note === ADDRESS_NEEDED_NOTE ? "address" : note === CODE_NEEDED_NOTE ? "code" : "both");

function list(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

/** PURE. Name the missing detail and the next step. */
export function accessAskSentence(names: string[], addressOnly: string[] = []): string {
  const parts: string[] = [];
  if (names.length) parts.push(`${list(names)} can't be watched: enter ${names.length > 1 ? "their access codes" : "its access code"}`);
  if (addressOnly.length) parts.push(`Cobblr can't find ${list(addressOnly)} on your network, so it can't watch ${addressOnly.length > 1 ? "their" : "its"} prints. On ${addressOnly.length > 1 ? "each printer" : "the printer"}, open Settings, then Network, and enter the IP address shown there`);
  return parts.join("; ");
}

/** PURE. The request for the printers that are waiting. */
export function askFor(printers: Array<Pick<WaitingPrinter, "name" | "lacks">>): string {
  return accessAskSentence(printers.filter((p) => p.lacks !== "address").map((p) => p.name), printers.filter((p) => p.lacks === "address").map((p) => p.name)) + (printers.some((p) => p.lacks === "both") ? ". Also enter the IP address shown in Settings, then Network, for each printer needing both" : "");
}

export async function recordPrinterName(db: Kysely<DigifabDB>, connId: string, deviceId: string, name: string): Promise<void> {
  if (!name) return;
  await db.updateTable("digifab_printer_cameras").set({ name: name.slice(0, 200) }).where("connection_id", "=", connId).where("device_id", "=", deviceId).execute();
}

export async function printersNeedingAccess(db: Kysely<DigifabDB>): Promise<Array<WaitingPrinter & { asked: boolean }>> {
  const rows = await db.selectFrom("digifab_printer_cameras").select(["connection_id", "device_id", "name", "asked_at", "note"])
    .where("state", "=", "none").where("note", "in", NOTES).execute();
  rows.sort((a, b) => (a.name ?? a.device_id).localeCompare(b.name ?? b.device_id) || a.device_id.localeCompare(b.device_id));
  const ready = await addressRequestsReady(db);
  return rows.filter((r) => r.note !== ADDRESS_NEEDED_NOTE || ready.has(`${r.connection_id}:${r.device_id}`)).map((r) => ({
    connection_id: r.connection_id,
    device_id: r.device_id,
    name: r.name || r.device_id,
    lacks: r.note === LAN_ACCESS_NEEDED_NOTE && !ready.has(`${r.connection_id}:${r.device_id}`) ? "code" as const : lacksOf(r.note),
    asked: !!r.asked_at,
  }));
}

export type SendAsk = (sentence: string, printers: WaitingPrinter[]) => Promise<void>;

/** Ask only for printers not named in an earlier notice. */
export async function askForAccessCodes(db: Kysely<DigifabDB>, send: SendAsk): Promise<string | null> {
  const waiting = await printersNeedingAccess(db);
  if (!waiting.some((p) => !p.asked)) return null;
  const printers = waiting.filter((p) => !p.asked).map(({ connection_id, device_id, name, lacks }) => ({ connection_id, device_id, name, lacks }));
  const sentence = askFor(printers);
  await send(sentence, printers);
  for (const p of printers) await db.updateTable("digifab_printer_cameras").set({ asked_at: new Date() })
    .where("connection_id", "=", p.connection_id).where("device_id", "=", p.device_id).execute();
  return sentence;
}

/** The workspace's owners are told, once per request, with a link to the one form. */
export async function raiseAccessAsk(db: Kysely<DigifabDB>, orgId: string): Promise<string | null> {
  return askForAccessCodes(db, async (sentence) => {
    const people = await platform().notifications.audienceFor(orgId, CAMERA_ACCESS_EVENT).catch(() => [] as string[]);
    await Promise.all(people.map((userId) =>
      // dispatch-per-row-ok: one message per person, naming every printer waiting
      sendDeviceNotice({ timing: noticeTiming(true, null, new Date()), urgency: "ordinary", orgId, userId, eventType: CAMERA_ACCESS_EVENT, message: sentence, link_url: CAMERA_ACCESS_LINK, module: "digifab", card: { heading: "Printers that can't be watched yet", body: sentence } }).catch(() => {}),
    ));
  });
}
