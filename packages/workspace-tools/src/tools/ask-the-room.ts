import { z } from "zod";
import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import { type WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  module: "core-scan",
  name: "ask_the_room",
  description:
    "Ask whoever stands at a machine one short question: it shows on the printer room's screen, phones and the machine's page. You never answer it yourself. Returns question_id; call again with only question_id to read the answer and who gave it, that nobody answered, or that it was withdrawn. Plain words, no links.",
  mode: "write",
  // Asking changes nothing until a person answers, and reading the answer is
  // this same tool, so no card stands in front of either; the route limits it.
  // With Changes off it is not offered at all.
  consentBy: "the-answer",
  params: {
    question_id: z.string().uuid().optional().describe("Read this question's outcome"),
    withdraw: z.boolean().optional().describe("With question_id: take it back"),
    sentence: z.string().max(200).optional(),
    detail: z.string().max(300).optional().describe("What to do, or what goes wrong unanswered"),
    answers: z
      .array(z.union([z.string(), z.object({ label: z.string(), effect: z.enum(["say", "heat", "start"]) })]))
      .max(8)
      .optional()
      .describe("Button labels. Mark one that heats or starts a machine with its effect"),
    subject_kind: z.string().optional().describe("The machine's record kind"),
    subject_id: z.string().optional(),
    urgency: z.enum(["now", "soon", "whenever"]).optional().describe("now only for a hot or stuck machine"),
    minutes: z.number().min(1).max(1440).optional().describe("How long it is worth asking; default 60"),
  },
  execute: async (api, args) => {
    if (typeof args.question_id === "string") {
      const at = `/room/questions/${encodeURIComponent(args.question_id)}`;
      const res = args.withdraw === true ? await api.request("POST", `${at}/withdraw`, {}) : await api.request("GET", at);
      if (res.status >= 400) return toolFail(apiErrorMessage(res, "that question could not be read"));
      return toolOk(answerOf(res.body));
    }
    if (typeof args.sentence !== "string" || !Array.isArray(args.answers) || args.answers.length === 0) {
      return toolFail("Give a sentence and at least one answer, or a question_id to read.");
    }
    const subject = typeof args.subject_kind === "string" && typeof args.subject_id === "string" ? { kind: args.subject_kind, id: args.subject_id } : null;
    const res = await api.request("POST", "/room/questions", {
      sentence: args.sentence,
      answers: args.answers,
      ...(typeof args.detail === "string" ? { detail: args.detail } : {}),
      ...(subject ? { subject } : {}),
      ...(args.urgency ? { urgency: args.urgency } : {}),
      ...(typeof args.minutes === "number" ? { expires_in_minutes: args.minutes } : {}),
    });
    if (res.status >= 400) return toolFail(apiErrorMessage(res, "the question could not be asked"));
    return toolOk({ ...answerOf(res.body), next: "Nobody has answered yet. Read it again later with question_id; never say it was answered before it is." });
  },
};

/** The reading with its id under the name the tool takes it by. */
function answerOf(body: Record<string, unknown>): Record<string, unknown> {
  const { id, ...rest } = body;
  return { question_id: id, ...rest };
}

export default tool;
