import type { Request, Response } from "express";
import { sql } from "kysely";
import { verifyImpersonation } from "./jwt.js";
import { meta } from "../db/meta.js";

export const VIEW_AS_UNAVAILABLE = "Not available while viewing as somebody.";

export const VIEW_AS_ACCOUNT_READS = ["/me", "/me/capabilities"] as const;

export function viewAsRoute(method: string, path: string, mode: string = "read"): "workspace" | "orgs" | "person" | "operator" | "refuse" {
  let decoded: string;
  try { decoded = decodeURIComponent(path.split("?")[0]!); } catch { return "refuse"; }
  const clean = decoded.replace(/^\/api\/v1/, "").replace(/\/$/, "");
  const read = method === "GET" || method === "HEAD";
  if ((read && clean === "/super-admin/impersonations") ||
      ((read || method === "PATCH") && /^\/super-admin\/impersonations\/[^/]+$/.test(clean))) return "operator";
  if (clean.startsWith("/super-admin")) return "refuse";
  if (clean === "/me" || clean.startsWith("/me/")) {
    return read && VIEW_AS_ACCOUNT_READS.some((route) => route === clean) ? "person" : "refuse";
  }
  // The public add-on list: nobody's data, and the dashboard reads it. A named source is fetched, so it stays out.
  if (read && clean === "/registry/index" && !path.includes("?")) return "person";
  if (clean === "/orgs") return read ? "orgs" : "refuse";
  if (!/^\/orgs\/[^/]+(\/|$)/.test(clean)) return "refuse";
  const query = new URLSearchParams(path.split("?")[1] ?? "");
  if (query.getAll("include_secrets").some((value: string) => !["false", "0"].includes(value))) return "refuse";
  const relative = clean.replace(/^\/orgs\/[^/]+/, "");
  if (/(?:^|\/)(vault|api-tokens|credentials|secrets?|passwords?|api-keys?|access-codes?|reveal)(?:\/|$)/i.test(relative)) return "refuse";
  return read || mode === "write" ? "workspace" : "refuse";
}

export async function applyViewAs(req: Request, res: Response): Promise<boolean> {
  const token = req.get("X-Impersonation");
  if (!token) return true;
  const refuse = (status: number, code: string, message: string) => {
    res.status(status).json({ error: { code, message } });
    return false;
  };
  let claims;
  try { claims = await verifyImpersonation(token); }
  catch { return refuse(401, "impersonation_expired", "View-as session expired or invalid."); }
  if (!req.session?.is_platform_admin || claims.sub !== req.session.id) return refuse(403, "impersonation_mismatch", VIEW_AS_UNAVAILABLE);
  const grant = await meta.selectFrom("impersonation_sessions").selectAll().where("id", "=", claims.sid).executeTakeFirst();
  if (!grant || grant.org_id !== claims.org || grant.target_user_id !== claims.act || grant.operator_user_id !== claims.sub) return refuse(401, "impersonation_expired", "View-as session has ended or expired.");
  const decision = viewAsRoute(req.method, req.originalUrl, grant.mode);
  if (decision === "operator") return true;
  if (grant.ended_at || new Date(grant.expires_at).getTime() <= Date.now()) return refuse(401, "impersonation_expired", "View-as session has ended or expired.");
  const member = await meta.selectFrom("org_memberships as m").innerJoin("orgs as o", "o.id", "m.org_id").innerJoin("users as u", "u.id", "m.user_id")
    .select(["o.slug", "u.id", "u.email", "u.display_name", "u.title_pref"])
    .where("m.org_id", "=", claims.org).where("m.user_id", "=", claims.act).executeTakeFirst();
  if (!member) return refuse(403, "impersonation_scope", VIEW_AS_UNAVAILABLE);
  if (req.body?.include_secrets) return refuse(403, "impersonation_unavailable", VIEW_AS_UNAVAILABLE);
  if (decision === "refuse") return refuse(403, "impersonation_unavailable", VIEW_AS_UNAVAILABLE);
  const path = req.originalUrl.split("?")[0]!.replace(/^\/api\/v1/, "");
  if (decision === "workspace" && path.split("/")[2] !== member.slug) return refuse(403, "impersonation_scope", VIEW_AS_UNAVAILABLE);
  if (req.impersonation?.sessionId !== grant.id) await meta.updateTable("impersonation_sessions").set({ request_count: sql`request_count + 1` }).where("id", "=", grant.id).execute();
  req.impersonation = { operatorId: claims.sub, targetId: claims.act, orgId: claims.org, sessionId: claims.sid, mode: grant.mode };
  // A read answers as the viewed person. A change, once editing is armed, stays
  // the operator's own: a comment or a "made by" must never carry the viewed
  // person's name for something they did not do.
  if (decision === "workspace" && req.method !== "GET" && req.method !== "HEAD") return true;
  req.session = { ...req.session, id: member.id, email: member.email, display_name: member.display_name, title_pref: member.title_pref, is_platform_admin: false, token_org_id: claims.org };
  return true;
}
