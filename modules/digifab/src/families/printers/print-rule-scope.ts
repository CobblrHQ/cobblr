// Which printers a print-update rule covers by TAG or FAMILY (CobblrHQ/core#9911).
// A tag is one a printer's manager gives it, plus "camera" for a printer with a camera;
// a family is the printer's model ("P1P"). Both compare without regard to case.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";

export interface PrinterTraits {
  tags: string[];
  family: string[];
}

const norm = (s: string) => s.trim().toLowerCase();

/** PURE. Does a rule with this scope cover this printer (`me` is "<connection>:<device>")? */
export function scopeMatches(scopeType: string, scopeValue: string | null, me: string, traits: PrinterTraits): boolean {
  switch (scopeType) {
    case "all":
      if (scopeValue?.startsWith("except:")) {
        try { return !(JSON.parse(scopeValue.slice(7)) as string[]).includes(me); } catch { return false; }
      }
      return true;
    case "printer":
      return scopeValue === me;
    case "tag":
      return !!scopeValue && traits.tags.includes(norm(scopeValue));
    case "family":
      return !!scopeValue && traits.family.includes(norm(scopeValue));
    default:
      return false;
  }
}

/** What a printer is, as far as a rule's scope can ask: its tags, whether it has a camera, its model. */
export async function printerTraits(db: Kysely<DigifabDB>, connectionId: string, serial: string): Promise<PrinterTraits> {
  const tags = new Set<string>();
  const family = new Set<string>();
  const cache = await db.selectFrom("digifab_fleet_device_cache").select("devices").where("connection_id", "=", connectionId).executeTakeFirst().catch(() => undefined);
  const devices = Array.isArray(cache?.devices) ? (cache!.devices as Array<{ id?: string; tags?: string[]; camera_available?: boolean; camera_url?: string | null; versions?: { model?: string } | null }>) : [];
  const dev = devices.find((d) => d.id === serial);
  for (const t of dev?.tags ?? []) tags.add(norm(String(t)));
  if (dev?.camera_available || dev?.camera_url) tags.add("camera");
  if (dev?.versions?.model) family.add(norm(dev.versions.model));
  const own = await db.selectFrom("digifab_device_settings").select("camera_url").where("connection_id", "=", connectionId).where("remote_device_id", "=", serial).executeTakeFirst().catch(() => undefined);
  if (own?.camera_url) tags.add("camera");
  const v = await db.selectFrom("digifab_device_versions").select("model").where("connection_id", "=", connectionId).where("remote_device_id", "=", serial).executeTakeFirst().catch(() => undefined);
  if (v?.model) family.add(norm(v.model));
  return { tags: [...tags], family: [...family] };
}
