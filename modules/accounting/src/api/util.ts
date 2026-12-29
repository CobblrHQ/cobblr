import { LedgerRefused } from "../ledger.js";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { tenantContext, type OrgRole } from "../db.js";
import { roleSatisfies, roleRefusal } from "@cobblr/platform-contract/org-roles";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";

export function asyncHandler<R extends Request = Request>(
  handler: (req: R, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req as R, res, next).catch(next);
  };
}

export function badBody(res: Response, err: z.ZodError, message = invalidBodyMessage(err.issues)): void {
  res.status(400).json({ error: { code: "invalid_body", message, details: err.issues } });
}

export function requireRole(req: Request, res: Response, ...allowed: OrgRole[]): boolean {
  const ctx = tenantContext(req);
  // RANK-BASED, from the contract, rather than an exact-set membership test.
  //
  // Every call site lists roles longhand starting at "owner", meaning "this
  // role or better". An exact-set test reads that as "exactly these", which
  // silently excluded `editor` from every write in this module: an editor could
  // read the workspace and change nothing in it. See platform-contract's
  // org-roles.ts for the whole story.
  if (!roleSatisfies(ctx.role, allowed)) {
    res.status(403).json({
      error: { code: "forbidden", message: roleRefusal(allowed) },
    });
    return false;
  }
  return true;
}

/** A route that touches the books: a refusal is answered in its own words. */
export function booksHandler(handler: (req: Request, res: Response) => Promise<void>) {
  return asyncHandler(async (req, res) => {
    try {
      await handler(req, res);
    } catch (e) {
      if (!(e instanceof LedgerRefused)) throw e;
      res.status(e.status).json({ error: { code: e.code, message: e.message } });
    }
  });
}
