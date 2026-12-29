// The handler behind platform:take-back-my-creation (#10085): each record is
// judged on its own, so a batch takes back the rows that still qualify and
// says which did not and why.
import type { ActionInvokeContext } from "@cobblr/platform-contract";
import { platform } from "@cobblr/platform-contract";
import { meta } from "../db/meta.js";
import { currentActor } from "../lib/request-context.js";
import { deleteRefusal } from "./kind-delete.js";
import { takeBack } from "./take-back.js";

export async function takeBackMine(ctx: ActionInvokeContext): Promise<unknown> {
  const kindId = String(ctx.args?.kind ?? "").trim();
  const ids = [...new Set(String(ctx.args?.ids ?? "").split(",").map((s) => s.trim()).filter(Boolean))].slice(0, 100);
  const why = String(ctx.args?.why ?? "").trim().slice(0, 200);
  if (!kindId || !ids.length || !why) return { ok: false, error: "Name the kind, the record ids and what was wrong." };
  if (!ids.every((id) => /^[0-9a-f-]{36}$/i.test(id))) return { ok: false, error: "Those are not record ids." };
  if (!ctx.userId) return { ok: false, error: "A person has to be behind this." };
  const kinds = await platform().entities.listKindsForOrg(ctx.orgId);
  const kind = kinds.find((k) => k.id === kindId);
  if (!kind) return { ok: false, error: `There is no kind "${kindId}" here.` };
  const member = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", ctx.orgId).where("user_id", "=", ctx.userId).executeTakeFirst();
  const refused = await deleteRefusal({ orgId: ctx.orgId, userId: ctx.userId, role: member?.role ?? "guest" }, kind as never);
  if (refused) return { ok: false, error: refused.message };

  const gone: Array<{ id: string; title: string }> = [];
  const troubles: string[] = [];
  const left: string[] = [];
  let sent = false;
  const [module, type] = kindId.split(":") as [string, string];
  const org = await meta.selectFrom("orgs").select("slug").where("id", "=", ctx.orgId).executeTakeFirst();
  const rec = kind as typeof kind & { instance_name?: string | null; endpoints?: { delete?: string } | null };
  const template = rec.endpoints?.delete;
  if (!org || !template?.includes("{id}")) return { ok: false, error: "Records of this kind have no delete of their own, so this cannot take one back." };
  const base = rec.instance_name ? `/instances/${rec.instance_name}` : `/modules/${kind.module_name}`;
  for (const id of ids) {
    // RECORD-LINK-OK: this is the kind's DELETE endpoint, not a record page.
    const path = `${base}/${template.replace(/^\//, "").replace("{id}", id)}`; // lint-allow-detail-substitution
    const out = await takeBack(ctx.orgId, currentActor()?.apiTokenId ?? null, kindId, id, { orgSlug: org.slug, userId: ctx.userId, path });
    if (!out.ok) {
      left.push(`${id}: ${out.why}`);
      sent ||= !!out.sent;
      continue;
    }
    gone.push({ id, title: out.title });
    if (out.trouble) troubles.push(`${out.title}: ${out.trouble}. It is in Recently deleted.`);
    // The record is already gone: a history line that fails is said, never a reason to drop the Undo.
    await platform().activity.log({ orgId: ctx.orgId, userId: ctx.userId, action: "deleted", ref: { module, entityType: type, entityId: id }, diff: { name: out.title, note: `Undone by the assistant: ${why}` } })
      .catch((e: Error) => { console.warn(`[take-back] no history line for ${kindId} ${id}: ${e.message}`); troubles.push(`${out.title}: the history line could not be written. It is in Recently deleted.`); });
  }
  if (!gone.length && sent) return { ok: false, error: `${left.join("; ")}.` };
  if (!gone.length) return { ok: false, error: `Nothing was taken back. ${left.join("; ")}. It still waits for the person: delete it with the delete tool.` };
  return {
    ok: true,
    summary: `Took back ${gone.map((g) => g.title).join(", ")}. It can be put back for 30 days (platform:restore-deleted-record).${troubles.length ? ` ${troubles.join(" ")}` : ""}${left.length ? ` Left alone: ${left.join("; ")}.` : ""}`,
    data: {
      taken_back: gone,
      left,
      undo: gone.map((g) => ({ action_id: "platform:restore-deleted-record", args: { kind: kindId, entity_id: g.id } })),
    },
  };
}
