import type { NextFunction, Request, Response } from "express";
import type { z } from "zod";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { Refused } from "../refused.js";

export function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req, res, next).catch((error: unknown) => {
      if (error instanceof Refused) return void res.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.choices ? { details: { choices: error.choices } } : {}) } });
      next(error);
    });
  };
}

export function badBody(res: Response, err: z.ZodError): void {
  res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(err.issues), details: err.issues } });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function idOf(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new Refused("not_found", "That is not here any more.", 404);
  return value;
}
