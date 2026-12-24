// Where a Bambu printer is on the network, without anybody typing it (#10043).
//
// A printer says so itself: its full status report carries `net.info[].ip` as a little-endian integer (first byte
// is `ip & 255`), and the bridge's own scan hears each Bambu announce its serial and address. Either gives the
// camera the address it needs next to the access code the linked account already holds.
//
// Only a private address is taken. The name of the network and the hardware address in that same block are
// never read, stored or logged.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { isPrivateIp } from "../../../drivers/ssrf.js";

/** PURE. 839428288 is 192.168.8.50. Null for 0, a non-integer, or anything out of range. */
export function dottedFromLittleEndian(n: unknown): string | null {
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0 || n > 0xffffffff) return null;
  return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join(".");
}

/** PURE. The first entry of a status report's `net.info` that has an address, if that address is private. */
export function addressFromNet(net: unknown): string | null {
  const info = (net as { info?: unknown } | null | undefined)?.info;
  if (!Array.isArray(info)) return null;
  for (const entry of info) {
    const ip = dottedFromLittleEndian((entry as { ip?: unknown } | null)?.ip);
    if (!ip) continue;
    return isPrivateIp(ip) ? ip : null;
  }
  return null;
}

/** PURE. The private address the bridge's scan found for this serial, or null. */
export function addressFromDiscovery(items: unknown, serial: string): string | null {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const d = item as { driver?: unknown; serial?: unknown; address?: unknown } | null;
    if (d?.driver !== "bambu" || d.serial !== serial || typeof d.address !== "string") continue;
    return isPrivateIp(d.address) && /^\d{1,3}(\.\d{1,3}){3}$/.test(d.address) ? d.address : null;
  }
  return null;
}

/** Keep the address a printer reported, when it is new. A write only when it changed. */
export async function rememberReportedAddress(db: Kysely<DigifabDB>, connId: string, serial: string, ip: string): Promise<boolean> {
  if (!isPrivateIp(ip)) return false;
  const have = await db.selectFrom("digifab_printer_cameras").select("reported_ip").where("connection_id", "=", connId).where("device_id", "=", serial).executeTakeFirst();
  if (have?.reported_ip === ip) return false;
  await db.insertInto("digifab_printer_cameras").values({ connection_id: connId, device_id: serial, reported_ip: ip })
    .onConflict((oc) => oc.columns(["connection_id", "device_id"]).doUpdateSet({ reported_ip: ip })).execute();
  return true;
}

export async function readReportedAddress(db: Kysely<DigifabDB>, connId: string, serial: string): Promise<string | null> {
  return (await db.selectFrom("digifab_printer_cameras").select("reported_ip").where("connection_id", "=", connId).where("device_id", "=", serial).executeTakeFirst())?.reported_ip ?? null;
}
