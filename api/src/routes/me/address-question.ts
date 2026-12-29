import { Router, type Request } from "express";
import { answerIsNotKept } from "@cobblr/platform-contract/write-answers";
import { requireAuth } from "../../auth/middleware.js";
import { sessionAddressNonce } from "../../auth/jwt.js";
import { meta } from "../../db/meta.js";
import { addressNonceHash, addressQuestion, answerAddressQuestion, questionSentence } from "../../platform/prove-address.js";
import { announceSignInsEnded } from "../../platform/sign-ins-ended.js";
import { buildAuthResponse } from "../auth.js";

export const addressQuestionRouter = Router();

// GET /me/address-question: whether this account holds a question about what it held before
// its address was confirmed, and whether THIS session is the one that may answer it.
// AI-REACH: exempt: the person's own answer about their own sign-ins; an assistant that could press "keep" would approve itself.
addressQuestionRouter.get("/me/address-question", requireAuth, async (req, res, next) => {
  try {
    const q = await addressQuestion(req.session!.id);
    res.json({ question: q ? { ...q, sentence: questionSentence(q) } : null, can_answer: !!q && (await mayAnswerAddressQuestion(req)) });
  } catch (err) {
    next(err);
  }
});

// POST /me/address-question {answer: "keep" | "end"}: only the session that proved the address may answer.
// "end" ends every other sign-in, token and connection and hands back this person's new session.
// AI-REACH: exempt: the person's own answer about their own sign-ins; an assistant that could press "keep" would approve itself.
// REPLAY: answers once; a repeat finds no question
addressQuestionRouter.post("/me/address-question", requireAuth, async (req, res, next) => {
  try {
    const answer = req.body?.answer;
    if (answer !== "keep" && answer !== "end") {
      res.status(400).json({ error: { code: "invalid_body", message: "Answer keep or end." } });
      return;
    }
    const nonce = await sessionAddressNonce(req.headers.authorization);
    const out = await answerAddressQuestion(req.session!.id, nonce, answer);
    if (out === "no_question") {
      res.status(404).json({ error: { code: "no_question", message: "Nothing to answer." } });
      return;
    }
    if (out === "not_yours_to_answer") {
      res.status(403).json({ error: { code: "not_this_sign_in", message: "Only the sign-in that confirmed your address can answer. Use the link again, or sign in with it." } });
      return;
    }
    if (answer === "end") {
      announceSignInsEnded(req.session!.id);
      answerIsNotKept(res);
      // A new token for the same sign-in: it keeps the time of that sign-in, it does not make one.
      res.json({ answered: "end", ...(await buildAuthResponse(req.session!.id, req.session!.signed_in_at ?? null)) });
      return;
    }
    res.json({ answered: "keep" });
  } catch (err) {
    next(err);
  }
});

async function mayAnswerAddressQuestion(req: Request): Promise<boolean> {
  const nonce = await sessionAddressNonce(req.headers.authorization);
  if (!nonce) return false;
  const u = await meta.selectFrom("users").select(["address_question_hash", "email"]).where("id", "=", req.session!.id).executeTakeFirst();
  return !!u?.address_question_hash && u.address_question_hash === addressNonceHash(nonce, u.email);
}

