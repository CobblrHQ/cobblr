// /orgs/:slug/assistant-runs: an outside assistant's script, shown to the
// workspace's people. The doors that run scripts (the hosted MCP endpoint and
// the server a person runs themselves) send what ran; it is one line in
// Activity, where everything else that connection did already is.
//
// What a line says is built here from the tools' own names, not from words sent:
// a script's search, a reason a read failed or a kind this workspace does not
// have could carry something one person may read and another may not.

import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { RunLimiter } from "@cobblr/code-mode";
import { getTool } from "@cobblr/workspace-tools";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { foldAlike, plainHeading, STEPS_MAX, type RunRecord } from "@cobblr/platform-contract/run-record";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import { describeTool } from "@cobblr/platform-contract/tool-words";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import * as activity from "../platform/activity.js";
import { listKindsForOrg } from "../platform/entities.js";

export const assistantRunsRouter = Router({ mergeParams: true });

const CALLS_MAX = 200;
const RunBody = z.object({
  steps: z
    .array(
      z.object({
        heading: z.string().max(400).nullable(),
        calls: z
          .array(
            z.object({
              tool: z.string().min(1).max(80),
              kind: optionalText(80),
              state: z.enum(["done", "failed"]),
              times: z.number().int().min(1).max(CALLS_MAX),
            }),
          )
          .max(CALLS_MAX),
      }),
    )
    .min(1)
    .max(STEPS_MAX + 2),
});

/** The run in words every reader of the workspace's Activity may see. A name
 *  that is no read tool is left out: a script cannot have run one. */
export function runForEveryone(steps: z.infer<typeof RunBody>["steps"], kinds: ReadonlySet<string>): RunRecord {
  const out: RunRecord = { steps: [], calls: 0 };
  for (const s of steps) {
    const calls = s.calls
      .filter((c) => getTool(c.tool)?.mode === "read")
      .map((c) => {
        const kind = c.kind && kinds.has(c.kind) ? c.kind : undefined;
        return { tool: c.tool, ...(kind ? { kind } : {}), text: describeTool(c.tool, kind ? { kind } : {}), state: c.state, ...(c.times > 1 ? { times: c.times } : {}) };
      });
    const heading = (s.heading !== null && plainHeading(s.heading)) || null;
    if (!heading && calls.length === 0) continue;
    out.steps.push({ heading, calls: foldAlike(calls) });
    out.calls += calls.reduce((n, c) => n + (c.times ?? 1), 0);
  }
  return out;
}

/** As often as a connection may run a script (run-limiter.ts), and some. */
const limiter = new RunLimiter({ perWindow: 40, perConnection: 40, overall: 1_000 });

// AI-REACH: exempt: a door saying what a script it ran has read; the assistant
// neither chooses it nor can use it to change a record
// UI-REACH: sent by an assistant's connection; people read it in Activity
assistantRunsRouter.post("/", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: any member: it is a line about their own connection
    const door = req.session!.ai_door;
    if (door !== "mcp" && door !== "code") {
      res.status(403).json({ error: { code: "assistant_only", message: "Only an assistant's connection reports what a script did." } });
      return;
    }
    const body = RunBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(body.error.issues), details: body.error.issues } });
      return;
    }
    const entry = limiter.enter(`${req.session!.id}:${req.session!.api_token_id ?? ""}`);
    if (!entry.ok) {
      res.status(429).json({ error: { code: "too_many", message: "This connection has reported too many scripts in the last minute." } });
      return;
    }
    try {
      const orgId = req.tenant!.org.id;
      const record = runForEveryone(body.data.steps, new Set((await listKindsForOrg(orgId)).map((k) => k.id)));
      if (record.calls === 0) {
        res.json({ recorded: false });
        return;
      }
      const failed = record.steps.reduce((n, s) => n + s.calls.reduce((m, c) => m + (c.state === "failed" ? (c.times ?? 1) : 0), 0), 0);
      await activity.log({
        orgId,
        action: "assistant_script_run",
        ref: { module: null, entityType: "assistant_run", entityId: randomUUID() },
        diff: { steps: record.steps, calls: record.calls, failed },
      });
      res.json({ recorded: true });
    } finally {
      entry.leave();
    }
  } catch (err) {
    next(err);
  }
});
