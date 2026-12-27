// The tool list the stdio MCP server serves, built here so the server and the
// lint that counts what every turn sends read one list (#9933). The hosted
// endpoint's is hosted-tool-list.ts, the in-app chat's chat-tool-list.ts.
import type { z } from "zod";
import type { OutsideTool } from "./hosted-tool-list.js";
import { mcpParamsOf } from "./retry-key.js";
import { WORKSPACE_TOOLS, mcpToolName, type WorkspaceTool } from "./tools.js";

/** What the MCP SDK is told about a tool, beside its name. */
export interface StdioToolConfig {
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
}

export interface StdioToolSpec {
  name: string;
  config: StdioToolConfig;
}

/** A tool served beside the registry (code mode's), as this server offers it. */
export function stdioToolOf(t: OutsideTool & { title: string }, workspaceArg: z.ZodRawShape): StdioToolSpec {
  return { name: t.name, config: { title: t.title, description: t.description, inputSchema: { ...workspaceArg, ...t.params } } };
}

/** A registry tool, as this server offers it. */
export function stdioRegistryTool(t: WorkspaceTool, workspaceArg: z.ZodRawShape): StdioToolSpec {
  return stdioToolOf({ name: mcpToolName(t.name), title: t.name.replace(/_/g, " "), description: t.description, params: mcpParamsOf(t) }, workspaceArg);
}

/** Every tool the stdio server offers a token with no limits, in the order it registers them. */
export function stdioToolList(own: Readonly<Record<string, StdioToolConfig>>, outside: ReadonlyArray<OutsideTool & { title: string }>, workspaceArg: z.ZodRawShape): StdioToolSpec[] {
  return [
    ...Object.entries(own).map(([name, config]) => ({ name, config })),
    ...outside.map((t) => stdioToolOf(t, workspaceArg)),
    ...WORKSPACE_TOOLS.map((t) => stdioRegistryTool(t, workspaceArg)),
  ];
}
