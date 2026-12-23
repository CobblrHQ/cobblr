// The MCP tools the model is sent that are not in WORKSPACE_TOOLS (#9933).
//
// The tool-description budget counted the registry alone, while the hosted
// endpoint also serves cobblr_list_workspaces, cobblr_run and cobblr_types, and
// the stdio server its authoring and driving tools: sent on every turn,
// counted nowhere. The hosted list is built by the function the endpoint
// calls; the stdio server's own tools are read as text from its source, which
// cannot be loaded here without a build (its packages ship a dist).
import { readFileSync } from "node:fs";
import { hostedToolList, WORKSPACE_TOOLS, mcpToolName } from "../../packages/workspace-tools/src/index.js";
import { RUN_DESCRIPTION, RUN_PARAMS, TYPES_DESCRIPTION, TYPES_PARAMS } from "../../packages/code-mode/src/tool-words.js";

export interface ServedTool {
  door: "hosted" | "stdio";
  name: string;
  description: string;
  /** Characters the model is sent for it. */
  chars: number;
}

/** What the hosted endpoint serves beside the registry's tools. */
export function hostedOutsideRegistry(): ServedTool[] {
  const registry = new Set(WORKSPACE_TOOLS.map((t) => mcpToolName(t.name)));
  const code = [
    { name: "cobblr_run", description: RUN_DESCRIPTION, params: RUN_PARAMS },
    { name: "cobblr_types", description: TYPES_DESCRIPTION, params: TYPES_PARAMS },
  ];
  return hostedToolList(code)
    .filter((t) => !registry.has(t.name))
    .map((t) => ({ door: "hosted" as const, name: t.name, description: t.description, chars: JSON.stringify(t).length }));
}

const STDIO_SOURCE = "packages/mcp-server/src/tools.ts";

/** The stdio server's own tools (`own.registerTool("name", { description: "..." })`),
 *  by name and description. Their parameters are not counted: a zod shape is
 *  not text. */
export function stdioOwnTools(root = "."): ServedTool[] {
  const src = readFileSync(`${root}/${STDIO_SOURCE}`, "utf8");
  return [...src.matchAll(/own\.registerTool\(\s*"(cobblr_[a-z0-9_]+)",\s*\{[\s\S]*?\bdescription:\s*("(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)/g)].map((m) => {
    const description: string = m[2]!.startsWith("`") ? m[2]!.slice(1, -1) : JSON.parse(m[2]!);
    return { door: "stdio" as const, name: m[1]!, description, chars: m[1]!.length + description.length };
  });
}

/** How many `own.registerTool(` calls the source makes, so a pattern that stops matching one is seen. */
export function stdioOwnToolCalls(root = "."): number {
  return (readFileSync(`${root}/${STDIO_SOURCE}`, "utf8").match(/own\.registerTool\(\s*"cobblr_/g) ?? []).length;
}
