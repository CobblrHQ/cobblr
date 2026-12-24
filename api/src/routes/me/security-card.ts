// GET /me/security-card: whether to ask this person to sign out everywhere.
import { Router } from "express";
import { requireAuth } from "../../auth/middleware.js";
import { isOwnSignIn } from "../../auth/person-only.js";
import { showsSecurityCard } from "../../platform/security-card.js";

export const securityCardRouter = Router();

// UI-REACH: the dashboard's security card
// AI-REACH: exempt — whether to ask a person to sign themselves out; nothing for an assistant.
securityCardRouter.get("/me/security-card", requireAuth, async (req, res, next) => {
  try {
    res.json({ show: isOwnSignIn(req.session!) && (await showsSecurityCard(req.session!.id)) });
  } catch (err) {
    next(err);
  }
});
