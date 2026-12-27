// digifab:keep-model: the assistant's and the page's one way to keep the
// MakerWorld model of a Bambu print (library/keep-model.ts).
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { keepModel } from "../library/keep-model.js";
import { registerTakeBackKeptModel } from "./take-back-kept-model-action.js";

export function registerKeepModel(): void {
  platform().actions.registerHandler("digifab.keep-model", async (ctx) => {
    if (!ctx.userId) return { ok: false, error: "Sign in to keep a model." };
    const a = (ctx.args as Record<string, unknown> | null) ?? {};
    const connectionId = typeof a.connection_id === "string" ? a.connection_id : "";
    const taskId = typeof a.task_id === "string" ? a.task_id : "";
    if (!connectionId || !taskId) return { ok: false, error: "Say which print: its connection and task, as the print history lists them." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const r = await keepModel(db, { orgId: ctx.orgId, userId: ctx.userId, connectionId, taskId });
    return r.ok
      ? { ok: true, summary: `${r.created ? "Kept" : "Found"} the model${r.file === "kept" ? " with its file" : r.file === "already" ? "" : " (no file: " + (r.why_no_file ?? "none available") + ")"}.`, record_id: r.record_id, design_id: r.design_id, created: r.created, ...(r.attachment_id ? { attachment_id: r.attachment_id } : {}) }
      : { ok: false, error: r.error };
  });

  // UNDO: takes back only what this run made: the Models record when it made one (it goes to Recently deleted, with its file), else the file it attached to a record that was already there.
  platform().actions.registerUndo("digifab.keep-model", (result) => {
    const r = result as { ok?: unknown; record_id?: unknown; design_id?: unknown; created?: unknown; attachment_id?: unknown } | null;
    if (r?.ok !== true) return null;
    if (r.created === true && typeof r.record_id === "string" && typeof r.design_id === "string") return { action_id: "digifab:take-back-kept-model", args: { record_id: r.record_id, design_id: r.design_id } };
    if (typeof r.attachment_id === "string") return { action_id: "digifab:take-back-kept-model", args: { attachment_id: r.attachment_id } };
    return null;
  });
  registerTakeBackKeptModel();
}
