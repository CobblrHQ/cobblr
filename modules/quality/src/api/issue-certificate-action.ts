// Issue a certificate of conformance (quality:issue-certificate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { issueCertificate } from "../certificates.js";
import { certificateNumber } from "../rules.js";
import { text } from "../subject.js";
import { qualityDb, subjectOf } from "./subject-of.js";

export function registerIssueCertificateAction(): void {
  platform().actions.registerHandler("quality.issue-certificate", async (ctx) => {
    const order = await subjectOf(ctx.orgId, requireActionEntity(ctx));
    const a = ctx.args ?? {};
    const { cert: c, notAttached } = await issueCertificate(await qualityDb(ctx.orgId), ctx.orgId, ctx.userId, order.id, { template: text(a.template, 200), po_number: text(a.po_number, 200), shipment: text(a.shipment, 200), spec: text(a.spec, 500) });
    return { ok: true, summary: `${certificateNumber(c.number)} issued for ${c.customer ?? c.order_title}, signed by ${c.signed_name}.${notAttached ? ` ${notAttached} Download it from the certificate.` : " Its PDF is with the order's files."}`, data: { certificate: c.id } };
  });
}
