// The assistant's doors to the two settings on "Ways of working": what a role
// calls a field or a screen, and how a printed form is laid out. Same stores as
// the screens (role-layouts.ts, print-forms.ts).
import { z } from "zod";
import type { ActionInvokeContext } from "@cobblr/platform-contract";
import { PrintLayoutSchema, resolvePrintForm, type PrintLayout, type ResolvedPrintForm } from "@cobblr/platform-contract/print-form";
import { SCREEN_NAME, STOCK_ROLES, type RoleLayout } from "@cobblr/platform-contract/role-layout";
import { meta } from "../db/meta.js";
import { registerHandler, registerUndo } from "./actions.js";
import { kindIsHere, listKindsForOrg } from "./entities.js";
import { resolveFieldDefsForKind } from "./field-defs.js";
import { allPrintForms, printLayout, savePrintLayout, PrintFormRefusal } from "./print-forms.js";
import { RoleLayoutRefusal, writeRoleLayout } from "./role-layouts.js";

type FindScreen = (orgId: string, said: string) => Promise<{ targetKind: "entity_kind" | "instance"; targetId: string; label: string } | { error: string }>;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** "everyone", a stock role, or a custom role by its name. */
async function roleKeyOf(orgId: string, said: string): Promise<{ key: string; words: string } | { error: string }> {
  const s = said.trim().replace(/s$/i, "").toLowerCase();
  if (["everyone", "all", "anyone"].includes(said.trim().toLowerCase())) return { key: "all", words: "everyone" };
  const custom = await meta.selectFrom("workspace_roles").select(["id", "name"]).where("org_id", "=", orgId).execute();
  const hit = custom.find((r) => same(r.name, said));
  if (hit) return { key: `role:${hit.id}`, words: hit.name };
  if ((STOCK_ROLES as readonly string[]).includes(s)) return { key: `stock:${s}`, words: `${s}s` };
  return { error: `no role called "${said}". Roles here: everyone, ${[...STOCK_ROLES, ...custom.map((r) => r.name)].join(", ")}` };
}

async function fieldOf(orgId: string, kind: string, said: string): Promise<{ name: string; label: string; custom: boolean } | { error: string }> {
  const defs = await resolveFieldDefsForKind(orgId, kind);
  const def = defs.find((d) => same(d.name, said) || same(d.display_label, said));
  if (def) return { name: def.name, label: def.display_label, custom: true };
  const known = (await listKindsForOrg(orgId)).find((k) => k.id === kind);
  if (!known) return { error: `there is no kind of record "${kind}" here` };
  const native = known.fields.find((f) => same(f.name, said) || same(f.name.replace(/_/g, " "), said));
  if (native) return { name: native.name, label: native.name.replace(/_/g, " "), custom: false };
  return { error: `no field called "${said}" there` };
}

const RoleArgs = z.object({
  role: z.string().trim().min(1),
  entity_kind: z.string().trim().min(1).optional(),
  field: z.string().trim().min(1).optional(),
  screen: z.string().trim().min(1).optional(),
  display_label: z.string().trim().max(160).nullable().optional(),
  hidden: z.boolean().nullable().optional(),
  position: z.number().int().nullable().optional(),
  required: z.boolean().nullable().optional(),
  default_value: z.string().max(2000).nullable().optional(),
  reset: z.boolean().optional(),
  previous: z.string().max(5000).optional(),
  expected: z.string().optional(),
});

async function setRoleField(ctx: ActionInvokeContext, findScreen: FindScreen) {
  const parsed = RoleArgs.safeParse(ctx.args ?? {});
  if (!parsed.success) return { ok: false as const, error: "Say the role, the field or screen, and what to change." };
  const a = parsed.data;
  const role = await roleKeyOf(ctx.orgId, a.role);
  if ("error" in role) return { ok: false as const, error: role.error };
  let entityKind: string;
  let name: string;
  let words: string;
  if (a.screen) {
    // Undo names the stored target itself.
    if (/^(entity_kind|instance):/.test(a.screen)) {
      entityKind = a.screen;
      words = a.screen.slice(a.screen.indexOf(":") + 1);
    } else {
      const found = await findScreen(ctx.orgId, a.screen);
      if ("error" in found) return { ok: false as const, error: found.error };
      entityKind = `${found.targetKind}:${found.targetId}`;
      words = found.label;
    }
    name = SCREEN_NAME;
  } else {
    if (!a.entity_kind || !a.field) return { ok: false as const, error: "Say which field on which kind of record, or which screen." };
    const field = await fieldOf(ctx.orgId, a.entity_kind, a.field);
    if ("error" in field) return { ok: false as const, error: field.error };
    if (!field.custom && (a.required != null || a.default_value != null || a.position != null)) {
      return { ok: false as const, error: `"${field.label}" is built in: a role can rename it or hide it. Required, default and order apply to added fields.` };
    }
    entityKind = a.entity_kind;
    name = field.name;
    words = field.label;
  }
  const patch = {
    label: a.display_label,
    hidden: a.hidden,
    order: a.position,
    required: a.required,
    default_value: a.default_value,
  };
  let previous: RoleLayout | null = null;
  if (a.previous !== undefined) {
    try {
      previous = JSON.parse(a.previous) as RoleLayout;
    } catch {
      return { ok: false as const, error: "That earlier setting cannot be read." };
    }
  }
  if (previous === null && !a.reset && Object.values(patch).every((v) => v === undefined)) {
    return { ok: false as const, error: "Nothing to change: give a new name, hidden, required, a default, a position, or reset." };
  }
  const at = { role_key: role.key, entity_kind: entityKind, name };
  const written = await writeRoleLayout(ctx.orgId, ctx.userId ?? null, at, a.reset ? null : previous !== null ? previous : patch, a.expected === undefined ? undefined : JSON.parse(a.expected), previous !== null);
  return {
    ok: true as const,
    summary: a.reset ? `"${words}" for ${role.words} is as the workspace has it` : `Changed "${words}" for ${role.words}`,
    data: { role: a.role, ...(a.screen ? { screen: entityKind } : { entity_kind: entityKind, field: name }), before: written.before, after: written.after },
  };
}

const FormArgs = z.object({
  form: z.string().trim().min(1),
  title: z.string().trim().max(120).nullable().optional(),
  blocks: z.string().max(2000).optional(),
  columns: z.string().max(1000).optional(),
  wording: z.string().max(4000).nullable().optional(),
  reset: z.boolean().optional(),
  layout: z.string().max(20000).optional(),
  expected: z.string().optional(),
});

const asLayout = (f: ResolvedPrintForm): PrintLayout => ({
  ...(f.title ? { title: f.title } : {}),
  logo_file_id: f.logo_file_id,
  blocks: f.blocks.map((b) => ({ id: b.id, on: b.on, label: b.label, ...(b.kind === "text" || b.kind === "signature" ? { text: b.text } : {}) })),
  columns: f.columns.map((c) => ({ id: c.id, on: c.on, label: c.label })),
});

/** The named pieces shown, in the order said; the rest off after them. */
function arrange<T extends { id: string; on: boolean; label?: string }>(parts: T[], said: string, what: string): T[] | { error: string } {
  const wanted: T[] = [];
  for (const word of said.split(",").map((w) => w.trim()).filter(Boolean)) {
    const hit = parts.find((p) => same(p.id, word) || same(p.label ?? "", word));
    if (!hit) return { error: `this form has no ${what} called "${word}". It has: ${parts.map((p) => p.label ?? p.id).join(", ")}` };
    if (!wanted.includes(hit)) wanted.push(hit);
  }
  return [...wanted.map((p) => ({ ...p, on: true })), ...parts.filter((p) => !wanted.includes(p)).map((p) => ({ ...p, on: false }))];
}

async function setPrintForm(ctx: ActionInvokeContext) {
  const parsed = FormArgs.safeParse(ctx.args ?? {});
  if (!parsed.success) return { ok: false as const, error: "Say which printed form, and what to change." };
  const a = parsed.data;
  const here = [];
  for (const f of allPrintForms()) if (await kindIsHere(ctx.orgId, f.kind)) here.push(f);
  const decl = here.find((f) => same(f.id, a.form) || same(f.label, a.form));
  if (!decl) return { ok: false as const, error: `no printed form called "${a.form}". There are: ${here.map((f) => f.label).join(", ")}` };
  let next: PrintLayout | null;
  if (a.reset) next = null;
  else if (a.layout !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(a.layout);
    } catch {
      return { ok: false as const, error: "That layout cannot be read." };
    }
    const checked = PrintLayoutSchema.safeParse(raw);
    if (!checked.success) return { ok: false as const, error: "That layout cannot be read." };
    next = checked.data;
  } else {
    if (a.title === undefined && a.blocks === undefined && a.columns === undefined && a.wording === undefined) {
      return { ok: false as const, error: "Nothing to change: give a title, the blocks or columns to show in order, wording, or reset." };
    }
    next = asLayout(resolvePrintForm(decl, await printLayout(ctx.orgId, decl.id)));
    if (a.title !== undefined) next.title = a.title ?? "";
    if (a.blocks !== undefined) {
      const blocks = arrange(next.blocks, a.blocks, "block");
      if ("error" in blocks) return { ok: false as const, error: blocks.error };
      next.blocks = blocks;
    }
    if (a.columns !== undefined) {
      const columns = arrange(next.columns, a.columns, "column");
      if ("error" in columns) return { ok: false as const, error: columns.error };
      next.columns = columns;
    }
    if (a.wording !== undefined) {
      next.blocks = next.blocks.filter((b) => b.id !== "text:wording");
      if (a.wording) next.blocks.push({ id: "text:wording", on: true, label: "Wording", text: a.wording });
    }
  }
  try {
    const { before } = await savePrintLayout(ctx.orgId, ctx.userId ?? null, decl.id, next, a.expected === undefined ? undefined : JSON.parse(a.expected));
    return {
      ok: true as const,
      summary: next ? `${decl.label} layout saved` : `${decl.label} is the standard form again`,
      data: { form: decl.id, before, after: next },
    };
  } catch (err) {
    if (err instanceof PrintFormRefusal) return { ok: false as const, error: err.message };
    throw err;
  }
}

export function registerWorkWaysActions(findScreen: FindScreen): void {
  registerHandler("platform.set-role-field", async (ctx: ActionInvokeContext) => {
    try { return await setRoleField(ctx, findScreen); } catch (error) {
      if (error instanceof RoleLayoutRefusal) return { ok: false as const, error: error.message };
      throw error;
    }
  });
  // UNDO: the whole setting for that role and field as it was before.
  registerUndo("platform.set-role-field", (result) => {
    const d = (result as { data?: Record<string, unknown> } | null)?.data;
    if (!d || typeof d.role !== "string" || !d.before) return null;
    const { before, after, ...where } = d;
    return { action_id: "platform:set-role-field", args: { ...where, previous: JSON.stringify(before), expected: JSON.stringify(after) } };
  });
  registerHandler("platform.set-print-form", (ctx: ActionInvokeContext) => setPrintForm(ctx));
  registerUndo("platform.set-print-form", (result) => {
    const d = (result as { data?: { form?: unknown; before?: unknown; after?: unknown } } | null)?.data;
    if (typeof d?.form !== "string" || d.before === undefined) return null;
    return { action_id: "platform:set-print-form", args: { form: d.form, expected: JSON.stringify(d.after), ...(d.before ? { layout: JSON.stringify(d.before) } : { reset: true }) } };
  });
}
