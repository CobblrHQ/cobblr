// Delete ONE record on the workspace owner's words (#9996): the handler behind
// `platform:delete-record-on-owners-words`. It is reached only through the
// invoke route's owner's-words door (assistant-owner-words.ts), which has
// already checked the switch, the owner, the quoted words and claimed the
// authorization. This is the refusal list and the delete itself.
//
// What it will not do, however the words read:
//   * more than one record: it takes a kind and ONE id, never a filter, a
//     list, a table, a member, a workspace or files in bulk;
//   * a record whose delete cannot be taken back: the kind must be one whose
//     delete passes the platform's capture boundary (Recently deleted), which
//     is the same writer lookup that boundary makes;
//   * a record this person's role may not delete (the kind's own rule).
// The delete is the kind's own declared route, run as the owner with no
// assistant door on it, so every check that route has runs unchanged.

import type { ActionInvokeContext } from "@cobblr/platform-contract";
import { platform } from "@cobblr/platform-contract";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { meta } from "../db/meta.js";
import { signSession } from "../auth/jwt.js";
import { deleteRefusal } from "./kind-delete.js";
import { getHistoryWriterFor } from "./history-store.js";
import { ownerWordsProofFor } from "./assistant-owner-words.js";

const ONE_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export async function deleteOneRecordOnWords(ctx: ActionInvokeContext): Promise<unknown> {
  const args = ctx.args ?? {};
  const kindId = typeof args.kind === "string" ? args.kind.trim() : "";
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!kindId || !id) return { ok: false, error: "Name the record kind and the one record's id." };
  if (!ONE_ID.test(id)) return { ok: false, error: "That is one record's id, never a list or a pattern. Name one record." };
  if (!ctx.userId) return { ok: false, error: "a person has to be behind this" };
  // The rule lives here: only the owner's-words door, holding a live claim for
  // exactly this record, gets a delete. A wire, a schedule, a digest or
  // notification button, a bundle, another action or a module's invoke() is
  // refused, whatever it says.
  if (!(await ownerWordsProofFor({ orgId: ctx.orgId, userId: ctx.userId, subject: `${kindId}:${id}` }))) {
    return { ok: false, error: "This deletes a record only on the owner's own words, given to an assistant they switched it on for. Nothing else can run it." };
  }

  return deleteRecordByKind(ctx, kindId, id);
}

/** The delete itself, shared with the Undo of a save from a link: the kind's own
 *  declared DELETE route, run as the person behind the call, so every check that
 *  route has runs unchanged and the record lands in Recently deleted. The caller
 *  has decided this delete is allowed; this is the refusal list that never moves. */
export async function deleteRecordByKind(ctx: ActionInvokeContext, kindId: string, id: string): Promise<unknown> {
  if (!ctx.userId) return { ok: false, error: "a person has to be behind this" };
  const kinds = (await platform().entities.listKindsForOrg(ctx.orgId)) as Array<{ id: string; module_name: string; instance_name?: string | null; display_name?: string | null; endpoints?: { delete?: string } | null }>;
  const kind = kinds.find((k) => k.id === kindId);
  const template = kind?.endpoints?.delete;
  if (!kind || !template) return { ok: false, error: `Records of "${kindId}" cannot be deleted this way: they have no delete of their own.` };
  if (!template.includes("{id}")) return { ok: false, error: "That kind's delete is not for one record, so it is not done on words." };

  const member = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", ctx.orgId).where("user_id", "=", ctx.userId).executeTakeFirst();
  const refused = await deleteRefusal({ orgId: ctx.orgId, userId: ctx.userId, role: member?.role ?? "guest" }, kind);
  if (refused) return { ok: false, error: refused.message };

  // The same lookup the capture boundary makes: no writer, no Recently deleted,
  // no delete on words ("This record cannot yet be safely deleted").
  if (!(await getHistoryWriterFor(ctx.orgId, kindId))) return { ok: false, error: "That kind of record cannot be put back from Recently deleted, so it still waits for a tap in the app." };

  const rec = await platform().entities.lookup(ctx.orgId, kindId, id).catch(() => null);
  if (!rec) return { ok: false, error: "That record is not here (it may already be deleted)." };

  const org = await meta.selectFrom("orgs").select("slug").where("id", "=", ctx.orgId).executeTakeFirst();
  if (!org) return { ok: false, error: "That workspace is not here." };
  const base = kind.instance_name ? `/instances/${kind.instance_name}` : `/modules/${kind.module_name}`;
  // RECORD-LINK-OK: this is the kind's DELETE endpoint, not a record page.
  const path = `${base}/${template.replace(/^\//, "").replace("{id}", encodeURIComponent(id))}`; // lint-allow-detail-substitution

  // The owner's own session: no assistant door, so this is the delete they
  // could press themselves, under their own role and the route's own checks.
  const token = await signSession(ctx.userId);
  const r = await apiFetch(`${selfOrigin()}/api/v1/orgs/${org.slug}${path}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    return { ok: false, error: body.error?.message ?? `The delete did not go through (${r.status}).` };
  }
  const deletionId = r.headers.get("x-cobblr-deleted-record");
  const title = rec.title || "the record";
  return {
    ok: true,
    summary: `Deleted ${title}. It is in Recently deleted for 30 days.`,
    data: { kind: kindId, id, title, deletion_id: deletionId },
  };
}
