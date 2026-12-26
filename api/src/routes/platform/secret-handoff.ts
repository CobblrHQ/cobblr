// The owner's screen for handing a secret to something outside Cobblr
// (secret-handoff.ts). Every door here answers the workspace owner's own
// signed-in session and nothing else: an assistant asks and collects through
// platform:request-secret-handoff and platform:collect-secret-handoff, and can
// never add a key, switch this on or approve.

import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import { requireAuth } from "../../auth/middleware.js";
import { requireRole } from "../../auth/capability.js";
import { withTenant } from "../../middleware/tenant.js";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { currentActor } from "../../lib/request-context.js";
import { addRecipient, approveHandoff, declineHandoff, handoffState, removeRecipient, setSwitch, type Proof, type Refused } from "../../platform/secret-handoff.js";

export const secretHandoffRouter = Router({ mergeParams: true });

const Password = optionalText(200);
const Switch = z.object({ on: z.boolean(), current_password: Password });
const Recipient = z.object({ name: z.string().max(200), public_key: z.string().max(2000), current_password: Password });
const Answer = z.object({ current_password: Password });

const proofOf = (password: string | null | undefined): Proof => ({ password: password ?? null, signedInAt: currentActor()?.signedInAt ?? null });

function answer(res: Response, r: { ok: true } | Refused): void {
  if (r.ok) {
    res.json(r);
    return;
  }
  res.status(r.code === "not_found" ? 404 : r.code === "too_many_tries" ? 429 : 403).json({ error: { code: r.code, message: r.message } });
}

/** A person, in their own session, as the workspace owner. The body is never
 *  echoed back by a refusal: it may hold a password. */
function ownerDoor(run: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      // ROLE: owner only, in their own session
      if (!requireRole(req, res, "owner")) return;
      if (!(await requireAPerson(req, res))) return;
      await run(req, res);
    } catch (err) {
      next(err);
    }
  };
}

const badBody = (res: Response) => res.status(400).json({ error: { code: "bad_body", message: "Fill in the fields and send them again." } });

// AI-REACH: exempt: the owner's own view of recipients and asks; an assistant reads its own ask with platform:collect-secret-handoff.
secretHandoffRouter.get("/:slug/secret-handoff", requireAuth, withTenant, ownerDoor(async (req, res) => {
  answer(res, await handoffState(req.tenant!.org.id, req.session!.id));
}));

// AI-REACH: exempt: switching the hand-off on is the owner's own step. An assistant that could would open the door it asks at.
// ROLE: owner only, in their own session (ownerDoor)
secretHandoffRouter.put("/:slug/secret-handoff/switch", requireAuth, withTenant, ownerDoor(async (req, res) => {
  const body = Switch.safeParse(req.body);
  if (!body.success) return void badBody(res);
  answer(res, await setSwitch(req.tenant!.org.id, req.session!.id, body.data.on, proofOf(body.data.current_password)));
}));

// AI-REACH: exempt: a recipient's key is added by the owner only; an assistant that could would hand itself the secret.
// ROLE: owner only, in their own session (ownerDoor)
secretHandoffRouter.post("/:slug/secret-handoff/recipients", requireAuth, withTenant, ownerDoor(async (req, res) => {
  const body = Recipient.safeParse(req.body);
  if (!body.success) return void badBody(res);
  answer(res, await addRecipient(req.tenant!.org.id, req.session!.id, body.data, proofOf(body.data.current_password)));
}));

// AI-REACH: exempt: the owner's own recipients, removed by them.
// ROLE: owner only, in their own session (ownerDoor)
secretHandoffRouter.delete("/:slug/secret-handoff/recipients/:id", requireAuth, withTenant, ownerDoor(async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return void badBody(res);
  answer(res, await removeRecipient(req.tenant!.org.id, req.session!.id, id.data));
}));

// AI-REACH: exempt: the owner's own approval. An assistant that could would approve its own ask.
// ROLE: owner only, in their own session (ownerDoor)
secretHandoffRouter.post("/:slug/secret-handoff/requests/:id/approve", requireAuth, withTenant, ownerDoor(async (req, res) => {
  const body = Answer.safeParse(req.body ?? {});
  if (!body.success) return void badBody(res);
  answer(res, await approveHandoff(req.tenant!.org.id, req.session!.id, String(req.params.id), proofOf(body.data.current_password)));
}));

// AI-REACH: exempt: the owner's own no, beside the approval.
// ROLE: owner only, in their own session (ownerDoor)
secretHandoffRouter.post("/:slug/secret-handoff/requests/:id/decline", requireAuth, withTenant, ownerDoor(async (req, res) => {
  answer(res, await declineHandoff(req.tenant!.org.id, req.session!.id, String(req.params.id)));
}));
