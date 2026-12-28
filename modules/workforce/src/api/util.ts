import type { Request, Response, NextFunction } from "express";
import type { z } from "zod";
import { roleSatisfies, roleRefusal } from "@cobblr/platform-contract/org-roles";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { tenantContext, type OrgRole } from "../db.js";

export function asyncHandler(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req, res).catch(next);
  };
}

export function badBody(res: Response, err: z.ZodError): void {
  res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(err.issues), details: err.issues } });
}

export function requireRole(req: Request, res: Response, ...allowed: OrgRole[]): boolean {
  if (roleSatisfies(tenantContext(req).role, allowed)) return true;
  res.status(403).json({ error: { code: "forbidden", message: roleRefusal(allowed) } });
  return false;
}
