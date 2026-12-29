// What the model is told about code mode's tools, with nothing else in the
// file: the lint that counts what every turn sends reads it without
// loading the sandbox (scripts/lint-tool-descriptions.ts, #9933).
import { z } from "zod";

export const RUN_PARAMS = {
  script: z
    .string()
    .min(1)
    .max(20_000)
    .describe("JavaScript: the body of an async function. `await cobblr.<tool>({ ... })` calls a tool; `return` what you want back (plain data), console.log for notes. Before each group of calls, name it for the person watching: `step(\"Checking which printers are free\")`, one short verb phrase in quotes. No imports, no network, no files."),
} satisfies z.ZodRawShape;

export const TYPES_PARAMS = {
  module: z.string().optional().describe("One module's tools as TypeScript, e.g. kernel, projects. Leave out both arguments for the index."),
  kind: z.string().optional().describe("One record kind's fields as TypeScript, e.g. projects:task."),
} satisfies z.ZodRawShape;

export const RUN_DESCRIPTION =
  "Run JavaScript with await cobblr.<tool>(args). Read, join and count inside the script; return data or console.log notes. One lookup is cheaper as a plain tool call. Write calls become plan lines, never changes until agreed. Machines, mail and spending cannot be planned. Limits: 1 s compute, 30 s elapsed, 64 MB, 200 calls, 20,000 characters back. cobblr_types lists tools and fields.";

export const TYPES_DESCRIPTION =
  "TypeScript declarations for a script: one module's tools or one record kind's fields. No arguments: the index.";

export const APPLY_PARAMS = {
  plan: z.string().describe("The plan's id, from cobblr_run"),
  leave_out: z.array(z.number().int().min(1)).max(50).optional().describe("Line numbers not to do. A line that needs one of them is not done either."),
} satisfies z.ZodRawShape;

export const APPLY_DESCRIPTION =
  "Apply a cobblr_run plan after the person agrees. Each line uses your permissions; newer edits survive. Answers for every line. Works once, for a day.";
export interface CodeModeToolWords {
  name: "cobblr_run" | "cobblr_types" | "cobblr_apply_plan";
  title: string;
  description: string;
  params: z.ZodRawShape;
  /** It changes the workspace, so it goes to an outside assistant that may
   *  change things and to nobody else: in the chat the person answers a card. */
  changes?: true;
}

/** Code mode's tools, as both servers offer them. What each one does is in
 *  tools.ts, which cannot leave one of these out or add one of its own. */
export const CODE_MODE_TOOL_WORDS: readonly CodeModeToolWords[] = [
  { name: "cobblr_run", title: "Run a script", description: RUN_DESCRIPTION, params: RUN_PARAMS },
  { name: "cobblr_types", title: "Describe what a script can call", description: TYPES_DESCRIPTION, params: TYPES_PARAMS },
  { name: "cobblr_apply_plan", title: "Apply a script's plan", description: APPLY_DESCRIPTION, params: APPLY_PARAMS, changes: true },
];
