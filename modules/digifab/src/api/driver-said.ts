// A driver that says why it could not do something (DriverSaid) is an answer, not a crash. A printer that is
// off or asleep is the commonest of them: a route that awaits a driver and lets that escape answers a 500 and
// pages the owner for a printer left switched off. This is the module router's last stop for it.
import type { NextFunction, Request, Response } from "express";
import { DriverSaid } from "../job-truth.js";

const UNREACHABLE = /EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTDOWN|socket hang up|timed out/i;

export const CAMERA_UNREACHABLE = "The printer's camera can't be reached right now";

export function driverSaidAnswer(err: DriverSaid): { status: number; body: { error: { code: string; message: string } } } {
  if (UNREACHABLE.test(err.message)) {
    return { status: 409, body: { error: { code: "printer_unreachable", message: "The printer can't be reached right now. Check that it is on and on the network." } } };
  }
  const status = err.status >= 400 && err.status < 500 ? err.status : 409;
  return { status, body: { error: { code: "machine_said", message: /[.!?]$/.test(err.message) ? err.message : `${err.message}.` } } };
}

export function answerDriverSaid(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (!(err instanceof DriverSaid) || res.headersSent) return void next(err);
  const { status, body } = driverSaidAnswer(err);
  res.status(status).json(body);
}
