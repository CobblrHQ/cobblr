// What a person, or the assistant, is told about printing from a slicer: the
// address for one printer or the farm, the steps, and when the last upload
// came (#10068). Never a key: a person makes one on the card (POST
// /me/api-tokens) and it is shown to them once.
import { platform } from "@cobblr/platform-contract";
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { Router } from "express";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { tenantContext, tenantDb } from "../../../db.js";
import { asyncHandler, requireRole } from "../../../api/util.js";
import { FARM, printerOfTarget } from "../slicer-host/door.js";

export const SLICER_STEPS = [
  "In OrcaSlicer press the Wi-Fi icon beside the printer preset. In PrusaSlicer add a physical printer. In Cura install the OctoPrint Connection plugin.",
  "Choose OctoPrint as the host type, paste the address, and paste your key as the API key.",
  "Press Test. Then Upload files the sliced file in Cobblr, and Upload and print starts it after the same checks as Start.",
];

export async function slicerSetup(db: Kysely<DigifabDB>, slug: string, target: string) {
  if (target !== FARM && !(await printerOfTarget(db, target))) return null;
  const last = await db
    .selectFrom("digifab_slicer_uploads")
    .select(["created_at", "file_name", "outcome", "reason"])
    .where("target", "=", target)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  const path = `/api/v1/orgs/${slug}/modules/digifab/slicer-host/${target}`;
  return {
    target,
    path,
    address: publicBaseUrl() ? `${publicBaseUrl()}${path}` : null,
    steps: SLICER_STEPS,
    last_upload: last ? { at: last.created_at, name: last.file_name, outcome: last.outcome, reason: last.reason } : null,
  };
}

export const slicerSetupRouter = Router({ mergeParams: true });

slicerSetupRouter.get(
  "/:target",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const slug = (await platform().orgs.get(tenantContext(req).org.id))?.slug ?? "";
    const setup = await slicerSetup(tenantDb(req), slug, req.params.target!);
    if (!setup) return void res.status(404).json({ error: { code: "not_found", message: "That printer is not linked." } });
    res.json(setup);
  }),
);

export function registerSlicerSetupAction(): void {
  platform().actions.registerHandler("digifab.slicer-setup", async (ctx) => {
    const args = (ctx.args as Record<string, unknown> | null) ?? {};
    const printer = typeof args.printer === "string" ? args.printer.trim() : "";
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    let target = FARM;
    if (printer && printer.toLowerCase() !== FARM) {
      const links = await db.selectFrom("digifab_device_links").select(["machine_id", "machine_label", "remote_device_name"]).execute();
      const named = links.filter((l) => [l.machine_id, l.machine_label, l.remote_device_name].some((v) => v?.toLowerCase() === printer.toLowerCase()));
      if (named.length !== 1) return { ok: false, error: named.length ? `More than one printer is called "${printer}".` : `No linked printer is called "${printer}".` };
      target = named[0]!.machine_id;
    }
    const slug = (await platform().orgs.get(ctx.orgId))?.slug ?? "";
    const setup = await slicerSetup(db, slug, target);
    if (!setup) return { ok: false, error: "That printer is not linked." };
    return {
      ok: true,
      summary: `Address: ${setup.address ?? `this Cobblr's web address followed by ${setup.path}`}. ${setup.steps.join(" ")} The key is made by you on the "Print from your slicer" card; it is never shown to the assistant.`,
      ...setup,
    };
  });
  // It reads; there is nothing to put back.
  platform().actions.registerUndo("digifab.slicer-setup", () => null);
}
