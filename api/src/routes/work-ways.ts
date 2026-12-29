// /orgs/:slug/role-layouts and /orgs/:slug/print-forms: how this shop words its
// screens per role, and how it lays out what it prints.
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { ROLE_KEY_PATTERN } from "@cobblr/platform-contract/role-layout";
import { PrintLayoutSchema, resolvePrintForm } from "@cobblr/platform-contract/print-form";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import { requireCapability, requireRole } from "../auth/capability.js";
import { meta } from "../db/meta.js";
import { kindIsHere, lookup } from "../platform/entities.js";
import { listRoleLayouts, writeRoleLayout } from "../platform/role-layouts.js";
import { PrintFormRefusal, allPrintForms, printFormById, printLayout, renderPrintForm, savePrintLayout } from "../platform/print-forms.js";

export const workWaysRouter = Router({ mergeParams: true });

export async function customRolesOf(orgId: string): Promise<Array<{ id: string; name: string }>> {
  return meta.selectFrom("workspace_roles").select(["id", "name"]).where("org_id", "=", orgId).orderBy("name").execute();
}

// AI-REACH: exempt — the settings screen's own list; platform:set-role-field takes the role by name.
workWaysRouter.get("/:slug/role-layouts", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin", "editor")) return;
    res.json({ items: await listRoleLayouts(req.tenant!.org.id), roles: await customRolesOf(req.tenant!.org.id) });
  } catch (err) {
    next(err);
  }
});

const RoleLayoutBody = z.object({
  role_key: z.string().regex(ROLE_KEY_PATTERN, "Choose a role."),
  entity_kind: z.string().min(1).max(200),
  name: z.string().min(1).max(100),
  reset: z.boolean().optional(),
  label: z.string().trim().max(160).nullable().optional(),
  hidden: z.boolean().nullable().optional(),
  order: z.number().int().nullable().optional(),
  required: z.boolean().nullable().optional(),
  default_value: z.string().max(2000).nullable().optional(),
});

// AI-ACTION: platform:set-role-field
workWaysRouter.put("/:slug/role-layouts", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:set-role-field"))) return;
    const body = RoleLayoutBody.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(body.error.issues) } });
    const { role_key, entity_kind, name, reset, ...patch } = body.data;
    const orgId = req.tenant!.org.id;
    if (role_key.startsWith("role:") && !(await customRolesOf(orgId)).some((r) => `role:${r.id}` === role_key)) {
      return void res.status(404).json({ error: { code: "not_found", message: "That role is not here." } });
    }
    res.json(await writeRoleLayout(orgId, req.session!.id, { role_key, entity_kind, name }, reset ? null : patch));
  } catch (err) {
    next(err);
  }
});

/** A form of a module this workspace has, or the answer is already sent. */
async function formHere(req: Request, res: Response) {
  const decl = printFormById(req.params.id!);
  if (decl && (await kindIsHere(req.tenant!.org.id, decl.kind))) return decl;
  res.status(404).json({ error: { code: "not_found", message: "That form is not here." } });
  return null;
}

// AI-REACH: exempt — the settings screen's list of forms; platform:set-print-form takes a form by name.
workWaysRouter.get("/:slug/print-forms", requireAuth, withTenant, async (req, res, next) => {
  try {
    const orgId = req.tenant!.org.id;
    const items = [];
    for (const f of allPrintForms()) {
      if (!(await kindIsHere(orgId, f.kind))) continue;
      const layout = await printLayout(orgId, f.id);
      items.push({ id: f.id, label: f.label, kind: f.kind, standard: !layout, layout, form: resolvePrintForm(f, layout) });
    }
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

// AI-REACH: exempt — record choices for a preview; the records are read through their own kinds.
workWaysRouter.get("/:slug/print-forms/:id/records", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin", "editor", "member")) return;
    const decl = await formHere(req, res);
    if (!decl) return;
    res.json({ items: await decl.records(req.tenant!.org.id, req.session!.id) });
  } catch (err) {
    next(err);
  }
});

async function page(req: Request, res: Response, recordId: string, draft?: z.infer<typeof PrintLayoutSchema>): Promise<void> {
  if (!requireRole(req, res, "owner", "admin", "editor", "member")) return;
  const decl = await formHere(req, res);
  if (!decl) return;
  const orgId = req.tenant!.org.id;
  // Printing a record needs the same sight of it as reading it.
  const record = z.string().uuid().safeParse(recordId).success ? await lookup(orgId, decl.kind, recordId, { userId: req.session!.id, role: req.tenant!.role }) : null;
  const html = record ? await renderPrintForm(orgId, req.session!.id, decl, recordId, draft, req.tenant!.role) : null;
  if (html === null) return void res.status(404).json({ error: { code: "not_found", message: "That record is not here." } });
  res.json({ html });
}

// AI-REACH: exempt — the page a person prints; the assistant reads the record itself.
workWaysRouter.get("/:slug/print-forms/:id/page", requireAuth, withTenant, async (req, res, next) => {
  try {
    await page(req, res, String(req.query.record ?? ""));
  } catch (err) {
    if (err instanceof PrintFormRefusal) return void res.status(400).json({ error: { code: "form_not_ready", message: err.message } });
    next(err);
  }
});

// AI-REACH: exempt — a preview of an unsaved layout on screen; it writes nothing.
// ROLE: any member (page() asks for member and for sight of the record)
workWaysRouter.post("/:slug/print-forms/:id/preview", requireAuth, withTenant, async (req, res, next) => {
  try {
    const body = z.object({ record_id: z.string(), layout: PrintLayoutSchema.nullable() }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(body.error.issues) } });
    await page(req, res, body.data.record_id, body.data.layout ?? { blocks: [], columns: [] });
  } catch (err) {
    if (err instanceof PrintFormRefusal) return void res.status(400).json({ error: { code: "form_not_ready", message: err.message } });
    next(err);
  }
});

// AI-ACTION: platform:set-print-form
workWaysRouter.put("/:slug/print-forms/:id", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:set-print-form"))) return;
    const body = z.object({ layout: PrintLayoutSchema.nullable() }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(body.error.issues) } });
    const decl = await formHere(req, res);
    if (!decl) return;
    res.json(await savePrintLayout(req.tenant!.org.id, req.session!.id, decl.id, body.data.layout));
  } catch (err) {
    if (err instanceof PrintFormRefusal) return void res.status(400).json({ error: { code: "form_not_ready", message: err.message } });
    next(err);
  }
});
