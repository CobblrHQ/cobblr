// The registry's tool names, read from the tool files as text, for a lint that
// must not load the registry. One reader, so two lints cannot disagree on what
// is registered (#7388: the tools moved from one file to a folder of them).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const TOOL_DIR = join("packages", "workspace-tools", "src", "tools");

/** Code mode's own tools (cobblr_run and the rest) without their prefix: they
 *  sit beside the registry, and a route one of them calls is reached by it. */
export function codeModeToolNames(root = "."): string[] {
  const src = readFileSync(join(root, "packages", "code-mode", "src", "tool-words.ts"), "utf8");
  return [...src.matchAll(/\bname:\s*"cobblr_([a-z0-9_]+)",/g)].map((m) => m[1]!);
}

/** Each tool file's own `name: "<tool>"`, at the top level of its object. */
export function registeredToolNames(root = "."): string[] {
  const dir = join(root, TOOL_DIR);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".test."))
    .flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/^ {2}name:\s*"([a-z0-9_]+)"/gm)].map((m) => m[1]!));
}
