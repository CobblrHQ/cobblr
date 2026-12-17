// Answer "Watch every printer's camera for failures" (digifab:answer-camera-watch): the handler its manifest
// entry names. The same write as the floor's prompt (PUT /failure/camera-watch).
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { answerCameraWatch } from "../camera/camera-watch.js";

const yesNo = (v: unknown): boolean | undefined => (v === true || v === "true" || v === "yes" ? true : v === false || v === "false" || v === "no" ? false : undefined);

export function registerAnswerCameraWatchAction(): void {
  platform().actions.registerHandler("digifab.answer-camera-watch", async (ctx) => {
    const yes = yesNo(ctx.args?.watch);
    if (yes === undefined) return { ok: false, error: "Say yes or no: watch every printer's camera for failures?" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const was = await answerCameraWatch(db, yes);
    return {
      ok: true,
      summary: yes ? "Every printer with a camera is watched for failures, and a printer that joins the farm is too. A printer's own switch still turns it off." : "Printers are not watched for failures unless a printer's own switch says so.",
      data: { was: was.was },
    };
  });
}
