import { Router } from "express";
import { requireAuth } from "../../auth/middleware.js";
import { requireRole } from "../../auth/capability.js";
import { withTenant } from "../../middleware/tenant.js";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { uploadedFile, UPLOAD_CEILING_BYTES } from "@cobblr/platform-contract/upload";
import { uploadMiddleware } from "../../platform/uploads.js";
import { answerOnce } from "../../platform/request-replays.js";
import type { OwnerSettingInput } from "../../platform/person-setting-steps.js";
import { ownSettingsApi } from "../../platform/own-settings-api.js";
import { OWNER_MAY_ALLOW, OWNER_WORDS_SWITCHES } from "@cobblr/platform-contract/assistant-start";
import { declineStartRequest, startStartRequest, waitingStartRequests } from "../../platform/assistant-start-requests.js";
import { answerSetStartSwitch, connectionsWithSwitch } from "../../platform/assistant-start.js";
import { approveSettingRequest, declineSettingRequest } from "../../platform/assistant-setting-requests.js";
import { isProofCode } from "../../auth/own-proof.js";
import { answerApprovals, listApprovals, proofForApprovals } from "../../platform/assistant-approvals.js";
import { confirmHeldChange, keepHeldChange, readHeldChange } from "../../platform/ai-held-changes.js";

export const assistantConnectionsRouter = Router({ mergeParams: true });

// The person's own connections that reach this workspace, each with its switch.
assistantConnectionsRouter.get(
  "/:slug/assistant-connections",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      // ROLE: owner only (the switch is the owner's)
      if (!requireRole(req, res, "owner")) return;
      const items = await connectionsWithSwitch(req.tenant!.org.id, req.session!.id);
      res.json({ items: req.impersonation ? items.map(item => ({ ...item, last_used_at: null })) : items });
    } catch (err) {
      next(err);
    }
  },
);

for (const allow of OWNER_MAY_ALLOW) {
  // AI-REACH: exempt: the owner's own switch, never an assistant's. An assistant that could turn it on would unlock itself, so this answers only a person's own signed-in session (requireAPerson) and no tool sets it (assistant-start.ts).
  assistantConnectionsRouter.put(
    `/:slug/assistant-connections/:kind/:id/${OWNER_WORDS_SWITCHES[allow].route}`,
    requireAuth,
    withTenant,
    async (req, res, next) => {
      try {
        // ROLE: owner only (the switch is the owner's), in their own session, for their own connection
        await answerSetStartSwitch(req, res, allow);
      } catch (err) {
        next(err);
      }
    },
  );
}

// AI-REACH: exempt: what waits for the owner's own tap. An assistant is told its request's id when it is refused and by asking again; listing and answering are the person's (assistant-start-requests.ts).
assistantConnectionsRouter.get("/:slug/assistant-start-requests", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: any member; each sees only the requests an assistant left for them
    res.json({ items: await waitingStartRequests(req.tenant!.org.id, req.session!.id) });
  } catch (err) {
    next(err);
  }
});

for (const [verb, answer] of [["start", startStartRequest], ["decline", declineStartRequest]] as const) {
  // AI-REACH: exempt: the owner's own answer to an assistant's request. An assistant that could tap Start would approve itself, so this answers only a person's own signed-in session (requireAPerson) and no tool reaches it (assistant-start-requests.ts).
  assistantConnectionsRouter.post(`/:slug/assistant-start-requests/:id/${verb}`, requireAuth, withTenant, async (req, res, next) => {
    try {
      // ROLE: any member, for a request left for them, in their own session
      if (!(await requireAPerson(req, res))) return;
      const done = await answer(String(req.params.id), req.session!.id);
      res.status(done.ok ? 200 : 409).json(done.ok ? { ok: true, message: done.message } : { error: { code: "not_started", message: done.message } });
    } catch (err) {
      next(err);
    }
  });
}

// AI-REACH: exempt: what waits for the owner's own tap, from every assistant. The assistant reads how its own requests went with platform:read-assistant-requests; listing and answering here are the person's (assistant-approvals.ts).
assistantConnectionsRouter.get("/:slug/assistant-approvals", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: any member; each sees only what an assistant left for them
    res.json({ items: await listApprovals(req.tenant!.org.id, req.session!.id) });
  } catch (err) {
    next(err);
  }
});

// AI-REACH: exempt: the owner's own answer to what assistants asked, one or many at once. An assistant that could answer would approve itself, so this answers only a person's own signed-in session (requireAPerson) and each request re-checks its own gate (assistant-approvals.ts).
assistantConnectionsRouter.post("/:slug/assistant-approvals/answer", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: any member, for what was left for them, in their own session
    if (!(await requireAPerson(req, res))) return;
    const body = (req.body ?? {}) as { decision?: unknown; all?: unknown; items?: unknown; current_password?: unknown };
    const decision = body.decision === "approve" || body.decision === "decline" ? body.decision : null;
    const items = Array.isArray(body.items)
      ? body.items.flatMap((i) => (i && typeof i === "object" && ((i as { kind?: unknown }).kind === "setting" || (i as { kind?: unknown }).kind === "start") && typeof (i as { id?: unknown }).id === "string" ? [{ kind: (i as { kind: "setting" | "start" }).kind, id: (i as { id: string }).id }] : []))
      : [];
    if (!decision || (body.all !== true && items.length === 0)) {
      res.status(400).json({ error: { code: "invalid_body", message: "Say { decision: \"approve\" | \"decline\" } and either all: true or the items to answer." } });
      return;
    }
    const which = body.all === true ? null : items.slice(0, 50);
    const proof = typeof body.current_password === "string" && body.current_password ? { password: body.current_password.slice(0, 200) } : {};
    // Asked once, before anything is answered, so the app can ask for the password and send the same answer again.
    const unproven = decision === "approve" ? await proofForApprovals(req.tenant!.org.id, req.session!.id, which, proof) : null;
    if (unproven) return void res.status(unproven.code === "too_many_tries" ? 429 : 403).json({ error: { code: unproven.code, message: unproven.message } });
    res.json({ results: await answerApprovals(req.tenant!.org.id, req.session!.id, decision, which, undefined, proof) });
  } catch (err) {
    next(err);
  }
});

for (const [verb, answer] of [["approve", approveSettingRequest], ["decline", declineSettingRequest]] as const) {
  // AI-REACH: exempt: the owner's own answer to a setting an assistant asked for. An assistant that could approve would unlock itself, so this answers only a person's own signed-in session (requireAPerson) and no tool reaches it (assistant-setting-requests.ts).
  assistantConnectionsRouter.post(`/:slug/assistant-setting-requests/:id/${verb}`, requireAuth, withTenant, uploadMiddleware({ maxBytes: UPLOAD_CEILING_BYTES, noun: "backup" }), async (req, res, next) => {
    try {
      // ROLE: any member, for a request left for them, in their own session
      if (!(await requireAPerson(req, res))) return;
      res.setHeader("Cache-Control", "no-store");
      answerOnce();
      const credentials: Record<string, Record<string, unknown>> = {};
      if (req.body?.owner_credentials !== undefined) {
        let given: unknown = req.body.owner_credentials;
        if (typeof given === "string") {
          try { given = JSON.parse(given); } catch { return void res.status(400).json({ error: { code: "invalid_input", message: "Enter credentials as a JSON object for each step." } }); }
        }
        if (!given || typeof given !== "object" || Array.isArray(given) || Object.entries(given).some(([key, value]) => !/^\d$/.test(key) || !value || typeof value !== "object" || Array.isArray(value))) return void res.status(400).json({ error: { code: "invalid_input", message: "Enter credentials as a JSON object for each step." } });
        Object.assign(credentials, given);
      }
      const ownerInput: OwnerSettingInput = {
        credentials,
        archive: uploadedFile(req) ?? undefined,
        call: ownSettingsApi(req),
      };
      const proof = typeof req.body?.current_password === "string" ? { password: req.body.current_password.slice(0, 200) } : {};
      const done = verb === "approve"
        ? await approveSettingRequest(String(req.params.id), req.tenant!.org.id, req.session!.id, undefined, proof, ownerInput)
        : await answer(String(req.params.id), req.tenant!.org.id, req.session!.id);
      if (!done.ok && isProofCode(done.code)) return void res.status(403).json({ error: { code: done.code, message: done.message } });
      if (!done.ok && done.code === "owner_input_needed") return void res.status(400).json({ error: { code: done.code, message: done.message } });
      if (!done.ok && done.owner_results === undefined) return void res.status(409).json({ error: { code: "not_changed", message: done.message } });
      res.json({ ok: done.ok, message: done.message, ...(done.owner_results?.length ? { owner_results: done.owner_results } : {}) });
    } catch (err) {
      next(err);
    }
  });
}

// AI-REACH: exempt: the page a held delete's notification opens. It is the owner's own question: what an assistant asked to delete, and what became of it. An assistant is told the change_id when it asks and reads the outcome by asking again (ai-held-changes.ts).
assistantConnectionsRouter.get("/:slug/assistant-changes/:id", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: any member; each reads only the changes an assistant held for them
    const change = await readHeldChange(req.tenant!.org.id, req.session!.id, String(req.params.id));
    if (!change) {
      res.status(404).json({ error: { code: "not_found", message: "That request is not here any more." } });
      return;
    }
    res.json(change);
  } catch (err) {
    next(err);
  }
});

for (const [verb, answer] of [["delete", confirmHeldChange], ["keep", keepHeldChange]] as const) {
  // AI-REACH: exempt: the owner's own answer to a delete an assistant asked for. An assistant that could press Delete it would approve itself, so this answers only a person's own signed-in session (requireAPerson) and no tool reaches it (ai-held-changes.ts).
  assistantConnectionsRouter.post(`/:slug/assistant-changes/:id/${verb}`, requireAuth, withTenant, async (req, res, next) => {
    try {
      // ROLE: any member, for a change held for them, in their own session
      if (!(await requireAPerson(req, res))) return;
      const done = await answer(String(req.params.id), req.session!.id);
      res.status(done.ok ? 200 : 409).json(done.ok ? { ok: true, message: done.message } : { error: { code: "not_changed", message: done.message } });
    } catch (err) {
      next(err);
    }
  });
}
