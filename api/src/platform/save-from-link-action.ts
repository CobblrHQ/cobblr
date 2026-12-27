// platform:save-from-link (#9880): the assistant's door to Save from a link.
// The card the person confirms IS the preview (name, credit, license, how many
// pictures and files, and what could not be read and why); the action then
// keeps everything the page offered, through the same code the table's button
// runs (link-intake.ts).
import type { ActionInvokeContext } from "@cobblr/platform-contract";
import { matchByLabel } from "@cobblr/platform-contract/said-names";
import { registerHandler, registerPlanner, registerUndo } from "./actions.js";
import { deleteRecordByKind } from "./delete-on-words.js";
import { declaredIntake, previewLink, saveLink, type LinkCtx } from "./link-intake.js";
import { listInstances } from "./instances.js";
import { meta } from "../db/meta.js";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

async function ctxOf(ctx: ActionInvokeContext, said: string): Promise<{ link: LinkCtx; label: string } | { error: string }> {
  if (!ctx.userId) return { error: "Only a person can save from a link." };
  if (!said) return { error: "list is required: the table to save it in (e.g. Models)" };
  const instances = await listInstances(ctx.orgId);
  const candidates = instances.map((i) => ({ label: i.display_name ?? i.instance_name, name: i.instance_name }));
  const exact = candidates.filter((c) => c.name === said.toLowerCase());
  const hit = exact.length === 1 ? exact[0]! : matchByLabel(said, candidates);
  if (!hit) return { error: `no table called "${said}"` };
  if ("ambiguous" in hit) return { error: `"${said}" could be ${hit.ambiguous.map((a) => `"${a.label}"`).join(" or ")}: which one?` };
  const decl = await declaredIntake(ctx.orgId, hit.name);
  if (!decl?.from_link) return { error: `${hit.label} does not save from a link.` };
  const org = await meta.selectFrom("orgs").select("slug").where("id", "=", ctx.orgId).executeTakeFirst();
  if (!org) return { error: "That workspace could not be found." };
  return { link: { orgId: ctx.orgId, slug: org.slug, userId: ctx.userId, instance: hit.name, decl }, label: hit.label };
}

export function registerSaveFromLinkAction(): void {
  registerPlanner("platform.save-from-link", async (ctx: ActionInvokeContext) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const c = await ctxOf(ctx, str(a.list));
    if ("error" in c) return { error: c.error };
    const out = await previewLink(c.link, a.url);
    if (!out.ok) return { error: out.message };
    const p = out.preview;
    const credit = [p.designer ? `by ${p.designer}` : null, p.license].filter(Boolean).join(", ");
    return {
      title: `Save ${str(a.name) || p.name || p.url} to ${c.label}`,
      lines: [
        `From ${p.site}${credit ? ` (${credit})` : ""}.`,
        p.existing_record_id ? "This link is already saved here, so nothing new is made." : `One new record with its link${p.images.length ? `, ${p.images.length} picture${p.images.length === 1 ? "" : "s"}` : ""}${p.files.length ? ` and ${p.files.length} file${p.files.length === 1 ? "" : "s"}` : ""}.`,
        ...p.notes,
      ],
    };
  });
  registerHandler("platform.save-from-link", async (ctx: ActionInvokeContext) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const c = await ctxOf(ctx, str(a.list));
    if ("error" in c) return { ok: false, error: c.error };
    const out = await saveLink(c.link, { url: a.url, name: str(a.name) || null });
    if (!out.ok) return { ok: false, error: out.message };
    const bits = [out.kept.files ? `${out.kept.files} file${out.kept.files === 1 ? "" : "s"}` : null, out.kept.images ? `${out.kept.images} picture${out.kept.images === 1 ? "" : "s"}` : null].filter(Boolean);
    return {
      ok: true,
      summary: `${out.created ? "Saved" : "Already had"} "${out.title}" in ${c.label}${bits.length ? ` with ${bits.join(" and ")}` : ""}.${out.notes.length ? ` ${out.notes.join(" ")}` : ""}${out.skipped.length ? ` Not kept: ${out.skipped.map((s) => `${s.what} (${s.why})`).join("; ")}` : ""}`,
      data: { record_id: out.record_id, instance: c.link.instance, created: out.created, notes: out.notes, skipped: out.skipped, touched: out.record_id ? [{ kind: `${c.link.instance}:item`, id: out.record_id, label: out.title, href: `/instances/${c.link.instance}` }] : [] },
    };
  });

  // UNDO: takes back only the record this save made (a link already saved made nothing, so it hands back no undo). The record goes to Recently deleted with the pictures and files kept on it.
  registerUndo("platform.save-from-link", (result) => {
    const d = (result as { ok?: unknown; data?: { created?: unknown; record_id?: unknown; instance?: unknown } } | null);
    if (d?.ok !== true || d.data?.created !== true || typeof d.data.record_id !== "string" || typeof d.data.instance !== "string") return null;
    return { action_id: "platform:take-back-saved-link", args: { instance: d.data.instance, record_id: d.data.record_id } };
  });
  registerHandler("platform.take-back-saved-link", async (ctx: ActionInvokeContext) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const instance = str(a.instance);
    const id = str(a.record_id);
    if (!instance || !id) return { ok: false, error: "Say which saved page." };
    const out = (await deleteRecordByKind(ctx, `${instance}:item`, id)) as { ok?: boolean; error?: string };
    return out.ok ? { ...out, summary: "Took the saved page back. It is in Recently deleted for 30 days." } : out;
  });
}
