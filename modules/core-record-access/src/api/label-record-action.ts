// Put a sensitivity label on a record (core-record-access:label-record). The panel's Sensitivity label (POST /records/:kind/:id/labels).
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { label } from "../service.js";
import { said, whoRuns } from "./action-caller.js";

export function registerLabelRecordAction(): void {
  platform().actions.registerHandler("core-record-access.label-record", (ctx) =>
    said(async () => {
      const entity = requireActionEntity(ctx);
      const done = await label(await whoRuns(ctx), entity, String(ctx.args?.label ?? ""));
      return { ok: true as const, summary: `Labelled ${done.label}.` };
    }),
  );
}
