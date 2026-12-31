import { Refusal } from "../refusal.js";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { tenantContext, type OrgRole } from "../db.js";
import { roleSatisfies, roleRefusal } from "@cobblr/platform-contract/org-roles";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";

export function asyncHandler<R extends Request = Request>(
  handler: (req: R, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req as R, res, next).catch((error) => {
      if (error instanceof Refusal) {
        res.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.module ? { module: error.module } : {}), ...(error.choices ? { details: { choices: error.choices } } : {}) } });
        return;
      }
      next(error);
    });
  };
}

export function badBody(res: Response, err: z.ZodError, message = invalidBodyMessage(err.issues)): void {
  res.status(400).json({ error: { code: "invalid_body", message, details: err.issues } });
}

export function requireRole(req: Request, res: Response, ...allowed: OrgRole[]): boolean {
  const ctx = tenantContext(req);
  if (!roleSatisfies(ctx.role, allowed)) {
    res.status(403).json({
      error: { code: "forbidden", message: roleRefusal(allowed) },
    });
    return false;
  }
  return true;
}
