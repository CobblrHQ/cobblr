// /api/v1/orgs/:slug/modules/digifab/links —
// machine↔farm-printer mapping. "This farm printer IS this Cobblr
// machine", so a job linked to the machine routes to the right printer.

import { Router } from "express";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { z } from "zod";
import { tenantContext, tenantDb } from "../db.js";
import { reportLinkedVersions } from "../version-read.js";
import { familyDeviceLinkChanged } from "../core/families.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const linksRouter = Router({ mergeParams: true });

const LINK_COLS = [
  "id",
  "connection_id",
  "remote_device_id",
  "remote_device_name",
  "machine_id",
  "machine_label",
  "created_at",
] as const;

const LinkCreate = z.object({
  connection_id: z.string().uuid(),
  remote_device_id: z.string().min(1).max(200),
  remote_device_name: z.string().max(200).nullable().optional(),
  machine_id: z.string().min(1).max(200),
  machine_label: z.string().max(200).nullable().optional(),
});

linksRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const rows = await tenantDb(req)
      .selectFrom("digifab_device_links")
      .select(LINK_COLS)
      .orderBy("created_at", "desc")
      .execute();
    res.json({ items: rows });
  }),
);

export type DeviceLinkInput = z.infer<typeof LinkCreate>;

/** Say that this farm printer IS this machine record. The page's Link and
 *  digifab:link-device both end here. Re-linking a printer moves it in place. */
export async function saveDeviceLink(db: Kysely<DigifabDB>, orgId: string, input: DeviceLinkInput) {
  const before = await db.selectFrom("digifab_device_links").select(["machine_label", "remote_device_name", "remote_device_id"]).where("connection_id", "=", input.connection_id).where("remote_device_id", "=", input.remote_device_id).executeTakeFirst();
  const row = await db
    .insertInto("digifab_device_links")
    .values({
      connection_id: input.connection_id,
      remote_device_id: input.remote_device_id,
      remote_device_name: input.remote_device_name ?? null,
      machine_id: input.machine_id,
      machine_label: input.machine_label ?? null,
    })
    .onConflict((oc) =>
      oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({
        machine_id: input.machine_id,
        machine_label: input.machine_label ?? null,
        remote_device_name: input.remote_device_name ?? null,
      }),
    )
    .returning(LINK_COLS)
    .executeTakeFirstOrThrow();
  // The machine learns what the device runs now, not at the next hourly read.
  await reportLinkedVersions(db, orgId, row);
  // A printer that joins the farm gets its channel; one renamed has its channel renamed.
  const nameOf = (l: { machine_label: string | null; remote_device_name: string | null; remote_device_id: string }) => l.machine_label || l.remote_device_name || l.remote_device_id;
  if (!before) await familyDeviceLinkChanged(db, orgId, { kind: "joined", link: row });
  else if (nameOf(before) !== nameOf(row)) await familyDeviceLinkChanged(db, orgId, { kind: "renamed", link: row });
  return row;
}

// AI-REACH: exempt — says which physical printer is which machine, so jobs for
// the machine go to that printer; only someone looking at the printer can
// tell, and a wrong link sends a print to the wrong bed
linksRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = LinkCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    res.status(201).json(await saveDeviceLink(tenantDb(req), tenantContext(req).org.id, parsed.data));
  }),
);

// AI-REACH: exempt — cuts the link that routes a machine's jobs to its
// printer; it is made by someone at the printer (see POST above)
linksRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const gone = await tenantDb(req).selectFrom("digifab_device_links").select(LINK_COLS).where("id", "=", req.params.id!).executeTakeFirst();
    if (gone) await familyDeviceLinkChanged(tenantDb(req), tenantContext(req).org.id, { kind: "left", link: gone });
    await tenantDb(req).deleteFrom("digifab_device_links").where("id", "=", req.params.id!).execute();
    res.status(204).end();
  }),
);
