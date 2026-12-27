// Custom-role management — admin-only.
//
// Workspace admins define named roles ("Sorter", "Buyer") that bundle
// multiple per-action capabilities. Members can be assigned one or
// more custom roles in addition to their stock role.
//
// See docs/modules/member-portal-and-permissions.md §7 +
// 2026-05-25-audit.md S2.

import { Router } from "express";
import { z } from "zod";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import * as activity from "../platform/activity.js";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { grantableActions } from "../platform/capability-grants.js";

export const customRolesRouter = Router({ mergeParams: true });

function requireAdmin(req: Parameters<typeof requireAuth>[0], res: Parameters<typeof requireAuth>[1]): boolean {
  // role-gate: exact — defining roles and handing them to people is
  // governance, not action; an editor does not inherit it by rank.
  if (req.tenant!.role !== "owner" && req.tenant!.role !== "admin") {
    res.status(403).json({ error: { code: "forbidden", message: "Admins only." } });
    return false;
  }
  return true;
}

/** A role goes by its name on the matrix and in every picker, so "Sorter" and
 *  "sorter" would be two rows no one can tell apart. */
async function nameIsTaken(orgId: string, name: string, exceptRole?: string): Promise<boolean> {
  let q = meta.selectFrom("workspace_roles").select("id").where("org_id", "=", orgId).where(sql<boolean>`lower(name) = ${name.toLowerCase()}`);
  if (exceptRole) q = q.where("id", "!=", exceptRole);
  return !!(await q.executeTakeFirst());
}

function refuseTakenName(res: Parameters<typeof requireAuth>[1], name: string): void {
  res.status(409).json({ error: { code: "role_name_taken", message: `There is already a role called "${name}". Pick another name, or edit that one.` } });
}

/** A capability no action or gate has grants nothing, and the role reads as if
 *  it did. One a role already holds may stay, so its list can still be saved
 *  after a module takes that action away. */
async function unknownCapability(orgId: string, capabilities: readonly string[], roleId?: string): Promise<string | null> {
  if (capabilities.length === 0) return null;
  const known = new Set((await grantableActions(orgId)).map((a) => a.action_id));
  if (roleId) {
    // Another workspace's role answers not found further on, whatever it was sent.
    const ours = await meta.selectFrom("workspace_roles").select("id").where("id", "=", roleId).where("org_id", "=", orgId).executeTakeFirst();
    if (!ours) return null;
    const held = await meta.selectFrom("workspace_role_capabilities").select("action_id").where("role_id", "=", roleId).execute();
    for (const h of held) known.add(h.action_id);
  }
  return capabilities.find((c) => !known.has(c)) ?? null;
}

function refuseUnknownCapability(res: Parameters<typeof requireAuth>[1], capability: string): void {
  res.status(400).json({ error: { code: "unknown_capability", message: `There is no capability called "${capability}", so this role would not grant it. Pick one from the list.` } });
}

const lostTheNameRace = (err: unknown) => (err as { code?: string }).code === "23505" && ((err as { constraint?: string }).constraint ?? "").includes("name");

// GET /orgs/:slug/roles — list custom roles in this workspace with
// their capability lists.
customRolesRouter.get(
  "/:slug/roles",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const orgId = req.tenant!.org.id;
      const roles = await meta
        .selectFrom("workspace_roles")
        .selectAll()
        .where("org_id", "=", orgId)
        .orderBy("name")
        .execute();
      const caps =
        roles.length > 0
          ? await meta
              .selectFrom("workspace_role_capabilities")
              .select(["role_id", "action_id"])
              .where(
                "role_id",
                "in",
                roles.map((r) => r.id),
              )
              .execute()
          : [];
      const capsByRole = new Map<string, string[]>();
      for (const c of caps) {
        const list = capsByRole.get(c.role_id) ?? [];
        list.push(c.action_id);
        capsByRole.set(c.role_id, list);
      }
      // Member-count per role for the matrix UI.
      const counts =
        roles.length > 0
          ? await meta
              .selectFrom("workspace_role_assignments")
              .select(["role_id", meta.fn.count<number>("user_id").as("count")])
              .where("org_id", "=", orgId)
              .where(
                "role_id",
                "in",
                roles.map((r) => r.id),
              )
              .groupBy("role_id")
              .execute()
          : [];
      const countByRole = new Map(counts.map((c) => [c.role_id, Number(c.count)]));
      res.json({
        items: roles.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          created_at: r.created_at,
          capabilities: capsByRole.get(r.id) ?? [],
          member_count: countByRole.get(r.id) ?? 0,
        })),
      });
    } catch (err) {
      next(err);
    }
  },
);

const CreateRole = z.object({
  name: readableNameField(80),
  description: optionalText(500),
  capabilities: z.array(z.string().min(1).max(120)).default([]),
});

// POST /orgs/:slug/roles — define a new custom role.
customRolesRouter.post(
  "/:slug/roles",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const parsed = CreateRole.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues },
        });
        return;
      }
      const orgId = req.tenant!.org.id;
      if (await nameIsTaken(orgId, parsed.data.name)) return void refuseTakenName(res, parsed.data.name);
      const notThere = await unknownCapability(orgId, parsed.data.capabilities);
      if (notThere) return void refuseUnknownCapability(res, notThere);
      const created = await meta.transaction().execute(async (trx) => {
        const row = await trx
          .insertInto("workspace_roles")
          .values({
            org_id: orgId,
            name: parsed.data.name,
            description: parsed.data.description ?? null,
            created_by: req.session!.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        if (parsed.data.capabilities.length > 0) {
          await trx
            .insertInto("workspace_role_capabilities")
            .values(
              parsed.data.capabilities.map((cap) => ({
                role_id: row.id,
                action_id: cap,
              })),
            )
            .onConflict((oc) => oc.doNothing())
            .execute();
        }
        return row;
      });
      await activity
        .log({
          orgId,
          userId: req.session!.id,
          action: "custom_role_created",
          ref: { module: null, entityType: "workspace_role", entityId: created.id },
          diff: { name: parsed.data.name, capabilities: parsed.data.capabilities },
        })
        .catch((err) => console.error("[custom-roles] log failed:", err));
      res.status(201).json({ role: created, capabilities: parsed.data.capabilities });
    } catch (err) {
      if (lostTheNameRace(err)) return void refuseTakenName(res, String((req.body as { name?: unknown }).name ?? "").trim());
      next(err);
    }
  },
);

const UpdateRole = z.object({
  name: readableNameField(80).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  description: z.string().max(500).nullable().optional(),
  /** Full replacement of the capability list. Pass an empty array to
   *  clear all capabilities. */
  capabilities: z.array(z.string().min(1).max(120)).optional(),
});

// PATCH /orgs/:slug/roles/:id — update name/description/capabilities.
customRolesRouter.patch(
  "/:slug/roles/:id",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const parsed = UpdateRole.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues },
        });
        return;
      }
      const orgId = req.tenant!.org.id;
      const id = req.params.id!;
      if (parsed.data.name !== undefined && (await nameIsTaken(orgId, parsed.data.name, id))) return void refuseTakenName(res, parsed.data.name);
      const notThere = parsed.data.capabilities ? await unknownCapability(orgId, parsed.data.capabilities, id) : null;
      if (notThere) return void refuseUnknownCapability(res, notThere);
      const found = await meta.transaction().execute(async (trx) => {
        // The capability rows carry no org_id, so every write below is
        // scoped through this owned, locked parent; the lock also makes two
        // saves at once replace in turn rather than merge.
        const role = await trx
          .selectFrom("workspace_roles")
          .select("id")
          .where("id", "=", id)
          .where("org_id", "=", orgId)
          .forUpdate()
          .executeTakeFirst();
        if (!role) return false;
        if (parsed.data.name !== undefined || parsed.data.description !== undefined) {
          const set: { name?: string; description?: string | null } = {};
          if (parsed.data.name !== undefined) set.name = parsed.data.name;
          if (parsed.data.description !== undefined) set.description = parsed.data.description;
          await trx
            .updateTable("workspace_roles")
            .set(set)
            .where("id", "=", id)
            .where("org_id", "=", orgId)
            .execute();
        }
        if (parsed.data.capabilities !== undefined) {
          await trx
            .deleteFrom("workspace_role_capabilities")
            .where("role_id", "=", id)
            .execute();
          if (parsed.data.capabilities.length > 0) {
            await trx
              .insertInto("workspace_role_capabilities")
              .values(
                parsed.data.capabilities.map((cap) => ({
                  role_id: id,
                  action_id: cap,
                })),
              )
              // Saved twice at once: both cleared, both insert; the same
              // capabilities once, never a 500 on the second.
              .onConflict((oc) => oc.doNothing())
              .execute();
          }
        }
        return true;
      });
      if (!found) {
        res.status(404).json({ error: { code: "not_found", message: "Role not found." } });
        return;
      }
      res.status(204).end();
    } catch (err) {
      if (lostTheNameRace(err)) return void refuseTakenName(res, String((req.body as { name?: unknown }).name ?? "").trim());
      next(err);
    }
  },
);

// DELETE /orgs/:slug/roles/:id — drop the role. Cascade clears
// assignments + capabilities.
customRolesRouter.delete(
  "/:slug/roles/:id",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const orgId = req.tenant!.org.id;
      const id = req.params.id!;
      await meta
        .deleteFrom("workspace_roles")
        .where("id", "=", id)
        .where("org_id", "=", orgId)
        .execute();
      await activity
        .log({
          orgId,
          userId: req.session!.id,
          action: "custom_role_deleted",
          ref: { module: null, entityType: "workspace_role", entityId: id },
        })
        .catch((err) => console.error("[custom-roles] log failed:", err));
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

const AssignmentBody = z.object({
  user_id: z.string().uuid(),
  role_id: z.string().uuid(),
});

// POST /orgs/:slug/role-assignments — assign a custom role to a member.
customRolesRouter.post(
  "/:slug/role-assignments",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const parsed = AssignmentBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues },
        });
        return;
      }
      const orgId = req.tenant!.org.id;
      // Verify target user is a member of this workspace.
      const member = await meta
        .selectFrom("org_memberships")
        .select(["user_id", "role"])
        .where("org_id", "=", orgId)
        .where("user_id", "=", parsed.data.user_id)
        .executeTakeFirst();
      if (!member) {
        res.status(404).json({ error: { code: "not_member", message: "User isn't a member." } });
        return;
      }
      if (member.role === "guest" || member.role === "viewer") {
        res.status(403).json({ error: { code: member.role === "viewer" ? "viewer_read_only" : "guest_read_only", message: member.role === "viewer" ? "Viewers cannot receive custom write roles." : "Guests are read-only. Change this person's role before assigning a custom role." } });
        return;
      }
      // Verify the role belongs to this workspace.
      const role = await meta
        .selectFrom("workspace_roles")
        .select("id")
        .where("id", "=", parsed.data.role_id)
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      if (!role) {
        res.status(404).json({ error: { code: "not_found", message: "Role not found." } });
        return;
      }
      await meta
        .insertInto("workspace_role_assignments")
        .values({
          org_id: orgId,
          user_id: parsed.data.user_id,
          role_id: parsed.data.role_id,
          assigned_by: req.session!.id,
        })
        .onConflict((c) => c.columns(["org_id", "user_id", "role_id"]).doNothing())
        .execute();
      res.status(201).end();
    } catch (err) {
      next(err);
    }
  },
);

customRolesRouter.delete(
  "/:slug/role-assignments",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const parsed = AssignmentBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues },
        });
        return;
      }
      const orgId = req.tenant!.org.id;
      await meta
        .deleteFrom("workspace_role_assignments")
        .where("org_id", "=", orgId)
        .where("user_id", "=", parsed.data.user_id)
        .where("role_id", "=", parsed.data.role_id)
        .execute();
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);
