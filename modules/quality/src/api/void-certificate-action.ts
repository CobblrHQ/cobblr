// Void a certificate (quality:void-certificate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { voidCertificate } from "../certificates.js";
import { certificateNumber } from "../rules.js";
import { text } from "../subject.js";
import { qualityDb } from "./subject-of.js";

export function registerVoidCertificateAction(): void {
  platform().actions.registerRecordCheck("quality:void-certificate", async ({ orgId, entity }) => {
    const c = await (await qualityDb(orgId)).selectFrom("quality_certificates").select("voided_at").where("id", "=", entity.id).executeTakeFirst();
    return c?.voided_at ? "It is already void." : null;
  });
  platform().actions.registerHandler("quality.void-certificate", async (ctx) => {
    const reason = text(ctx.args?.reason, 500);
    if (!reason) return { ok: false, error: "Say why it is void." };
    const c = await voidCertificate(await qualityDb(ctx.orgId), ctx.orgId, ctx.userId, requireActionEntity(ctx).id, reason);
    return { ok: true, summary: `${certificateNumber(c.number)} is void. Its items can be certified again.`, data: { certificate: c.id } };
  });
}
