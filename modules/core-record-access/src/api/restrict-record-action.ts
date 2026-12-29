// Keep a record to some people (core-record-access:restrict-record). The panel's Restrict (PUT /records/:kind/:id/rule).
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { restrict } from "../service.js";
import { said, whoRuns } from "./action-caller.js";

export function registerRestrictRecordAction(): void {
  platform().actions.registerHandler("core-record-access.restrict-record", (ctx) =>
    said(async () => {
      const entity = requireActionEntity(ctx);
      const raw = ctx.args?.audience;
      const names = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(",");
      const done = await restrict(await whoRuns(ctx), entity, names, typeof ctx.args?.note === "string" ? ctx.args.note : null);
      return { ok: true as const, summary: `Only ${done.audience_names.join(", ")} and the owner can open this now.` };
    }),
  );
}
