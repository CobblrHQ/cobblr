// POST|PUT /api/v1/upload-tickets/:token: the body is the file. Unauthenticated
// by design: the address IS the credential, good for one file of limited size
// for a few minutes (platform/upload-tickets.ts).
//
// Order matters: the address is checked (known, unused, unexpired) BEFORE any
// of the body is read, and a per-address-of-the-caller limit is applied first
// of all, so a guess or a spent address never makes the server buffer 8 MB.
import express, { Router } from "express";
import { checkUploadTicket, redeemUploadTicket, UPLOAD_TICKET_MAX_BYTES } from "../platform/upload-tickets.js";
import { makeIpLimiter, overLimit, rateLimited } from "../platform/ip-limiter.js";

export const uploadTicketsRouter = Router();

const limit = makeIpLimiter(60_000, 30);
const readBody = express.raw({ type: () => true, limit: UPLOAD_TICKET_MAX_BYTES + 1024 });

async function receive(req: express.Request, res: express.Response): Promise<void> {
  const token = String(req.params.token ?? "");
  const known = await checkUploadTicket(token);
  if (!known.ok) {
    res.status(known.status).json({ error: { code: known.code, message: known.message } });
    return;
  }
  await new Promise<void>((done, fail) => readBody(req, res, (e) => (e ? fail(e) : done())));
  if (res.headersSent) return;
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const got = await redeemUploadTicket(token, new Uint8Array(body));
  if (!got.ok) {
    res.status(got.status).json({ error: { code: got.code, message: got.message } });
    return;
  }
  res.status(got.status).json(got.body);
}

function guarded(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (overLimit(limit, req)) {
    rateLimited(res);
    return;
  }
  void receive(req, res).catch(next);
}

// UI-REACH: an assistant or script sends the bytes to the address it was handed; a person uploads on the page itself
// REPLAY: the address is single-use: the claim is one conditional UPDATE, so a resend after a lost answer is refused as already used and uploads nothing twice
// AI-REACH: exempt: the address an assistant is handed by platform:make-upload-address; it is the credential and takes no session
uploadTicketsRouter.post("/:token", guarded);
// UI-REACH: the same address, for a client that PUTs
// AI-REACH: exempt: the same address, for a client that PUTs
uploadTicketsRouter.put("/:token", guarded);
