// digifab:take-back-kept-model: the Undo of digifab:keep-model. It takes back only what that run made: the
// Models record it created (to Recently deleted, with its file), or the file it attached to a record already there.
import { platform } from "@cobblr/platform-contract";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { refusalOf } from "@cobblr/platform-contract/self-call-refusal";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { MODELS_INSTANCE } from "../library/keep-model.js";

export function registerTakeBackKeptModel(): void {
  platform().actions.registerHandler("digifab.take-back-kept-model", async (ctx) => {
    if (!ctx.userId) return { ok: false, error: "Sign in to take a model back." };
    const a = (ctx.args as Record<string, unknown> | null) ?? {};
    const recordId = typeof a.record_id === "string" ? a.record_id : "";
    const designId = typeof a.design_id === "string" ? a.design_id : "";
    const attachmentId = typeof a.attachment_id === "string" ? a.attachment_id : "";
    if (attachmentId && !recordId) {
      await platform().files.detach(ctx.orgId, attachmentId);
      return { ok: true, summary: "Took the file back off the model." };
    }
    if (!recordId || !designId) return { ok: false, error: "Say which kept model." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const known = await db.selectFrom("digifab_model_designs").select(["source_id"]).where("design_id", "=", designId).executeTakeFirst();
    if (!known) return { ok: true, summary: "That model is not kept any more." };
    if (known.source_id !== recordId) return { ok: false, error: "That design is kept as a different record, so it was left alone." };
    const org = await platform().orgs.get(ctx.orgId);
    if (!org) return { ok: false, error: "That workspace is gone." };
    const token = await platform().auth.mintSession({ userId: ctx.userId });
    const res = await apiFetch(`${selfOrigin()}/api/v1/orgs/${encodeURIComponent(org.slug)}/instances/${MODELS_INSTANCE}/items/${encodeURIComponent(recordId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok && res.status !== 404) return { ok: false, error: (await refusalOf(res, "The model could not be taken back.")).message };
    await db.deleteFrom("digifab_model_designs").where("design_id", "=", designId).where("source_id", "=", recordId).execute();
    return { ok: true, summary: "Took the model back. It is in Recently deleted for 30 days." };
  });
}
