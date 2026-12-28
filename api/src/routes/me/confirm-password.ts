// The person's own password, for the next ten minutes of things that ask who they are.
import { Router } from "express";
import { z } from "zod";
import { signSignInSession } from "../../auth/jwt.js";
import { requireAuth } from "../../auth/middleware.js";
import { checkCurrentPassword } from "../../auth/own-proof.js";
import { meta } from "../../db/meta.js";

export const confirmPasswordRouter = Router();

// "It's you" for the next ten minutes: the right password re-mints this session
// with now as its signed-in time, so several things that ask for proof ask once.
// AI-REACH: exempt: the person's own proof of who they are; an assistant that could give it would be proving itself.
// REPLAY: moves this session's signed-in time to now; a repeat moves it again
confirmPasswordRouter.post("/me/confirm-password", requireAuth, async (req, res, next) => {
  try {
    const parsed = z.object({ current_password: z.string().min(1).max(1000) }).safeParse(req.body);
    if (!parsed.success) {
      // The body holds a password: it is never echoed back.
      res.status(400).json({ error: { code: "invalid_body", message: "Give your password." } });
      return;
    }
    const user = await meta.selectFrom("users").select("password_hash").where("id", "=", req.session!.id).executeTakeFirstOrThrow();
    const refused = user.password_hash
      ? await checkCurrentPassword(req.session!.id, user.password_hash, parsed.data.current_password, req.ip)
      : { status: 403, code: "sign_in_again", message: "Sign out, sign in again, then do this within 10 minutes." };
    if (refused) {
      res.status(refused.status).json({ error: { code: refused.code, message: refused.message } });
      return;
    }
    res.json({ token: await signSignInSession(req.session!.id) });
  } catch (err) {
    next(err);
  }
});
