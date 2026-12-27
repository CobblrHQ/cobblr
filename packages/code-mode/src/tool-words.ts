// What the model is told about cobblr_run and cobblr_types, with nothing else
// in the file: the lint that counts what every turn sends reads it without
// loading the sandbox (scripts/lint-tool-descriptions.ts, #9933).
import { z } from "zod";

export const RUN_PARAMS = {
  script: z
    .string()
    .min(1)
    .max(20_000)
    .describe("JavaScript: the body of an async function. `await cobblr.<tool>({ ... })` calls a read tool; `return` what you want back (plain data), console.log for notes. Before each group of calls, name it for the person watching: `step(\"Checking which printers are free\")`, one short verb phrase in quotes. No imports, no network, no files."),
} satisfies z.ZodRawShape;

export const TYPES_PARAMS = {
  module: z.string().optional().describe("One module's tools as TypeScript, e.g. kernel, projects. Leave out both arguments for the index."),
  kind: z.string().optional().describe("One record kind's fields as TypeScript, e.g. projects:task."),
} satisfies z.ZodRawShape;

export const RUN_DESCRIPTION =
  "Run a short JavaScript program that reads: `cobblr.<tool>(args)` is every read tool (search_records, list_records, get_record, count_records, list_related, ...), and only what you return or console.log comes back. Use it when answering takes several reads, a join or a count; filter and count inside the script. A single lookup is cheaper as one plain tool call. Read only: it changes nothing and starts nothing. Limits: 1 s of compute, 30 s, 64 MB, 200 tool calls, about 20,000 characters back. cobblr_types describes the tools and record kinds.";

export const TYPES_DESCRIPTION =
  "TypeScript declarations, with doc comments, for what a cobblr_run script can call: one module's tools, or one record kind's fields. With no argument, the index of modules and kinds. Ask for one part.";

export interface CodeModeToolWords {
  name: "cobblr_run" | "cobblr_types";
  title: string;
  description: string;
  params: z.ZodRawShape;
}

/** Code mode's tools, as both servers offer them. What each one does is in
 *  tools.ts, which cannot leave one of these out or add one of its own. */
export const CODE_MODE_TOOL_WORDS: readonly CodeModeToolWords[] = [
  { name: "cobblr_run", title: "Run a read-only script", description: RUN_DESCRIPTION, params: RUN_PARAMS },
  { name: "cobblr_types", title: "Describe what a script can call", description: TYPES_DESCRIPTION, params: TYPES_PARAMS },
];
