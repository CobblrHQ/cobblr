// Set print timelapses (digifab:set-timelapse): the handler its manifest entry names. Wired in ../index.ts.
// The same write as PUT /timelapse/settings, so what a person sets at the page and what the assistant sets agree.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { SettingsBody } from "./timelapse.js";
import { readSettings, writeSettings } from "../timelapse/timelapse-store.js";

const bool = (v: unknown): boolean | undefined => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);
const num = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));

export function registerSetTimelapseAction(): void {
  platform().actions.registerHandler("digifab.set-timelapse", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const change = SettingsBody.safeParse({
      ...(bool(a.enabled) !== undefined ? { enabled: bool(a.enabled) } : {}),
      ...(num(a.max_mb) !== undefined ? { max_mb: num(a.max_mb) } : {}),
      ...(num(a.picture_days) !== undefined ? { picture_days: num(a.picture_days) } : {}),
      ...(num(a.video_days) !== undefined ? { video_days: num(a.video_days) } : {}),
    });
    if (!change.success) return { ok: false, error: "Space is at least 100 megabytes, and days are whole numbers from 1 to 3650." };
    if (!Object.keys(change.data).length) return { ok: false, error: "Say what to change: on or off, how much space, or how many days to keep pictures or videos." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const was = await readSettings(db);
    const now = await writeSettings(db, change.data);
    return {
      ok: true,
      summary: `${now.enabled ? "Timelapses are on for every printer with a camera" : "Timelapses are off"}: up to ${now.max_mb} megabytes, pictures kept ${now.picture_days} days and videos ${now.video_days} days.`,
      data: { before: { enabled: was.enabled, max_mb: was.max_mb, picture_days: was.picture_days, video_days: was.video_days } },
    };
  });
  platform().actions.registerUndo("digifab.set-timelapse", (result) => {
    const d = result as { ok?: unknown; data?: { before?: Record<string, unknown> } } | null;
    if (d?.ok !== true || !d.data?.before) return null;
    return { action_id: "digifab:set-timelapse", args: d.data.before };
  });
}
