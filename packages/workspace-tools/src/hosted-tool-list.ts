// The tool list the hosted MCP endpoint serves, built in one place so the
// endpoint and the lint that counts what every turn sends read the same list
// (#9933): code mode's two tools were about 2,000 characters nobody counted
// while the budget read as the whole.
import type { z } from "zod";
import { jsonSchemaOf } from "./schema.js";
import { mcpParamsOf } from "./retry-key.js";
import { WORKSPACE_TOOLS, mcpToolName } from "./tools.js";

const WORKSPACE_PROP = {
  workspace: { type: "string", description: "Workspace (org) slug. Optional if ?workspace= is set on the endpoint URL, or use cobblr_list_workspaces." },
};

/** `cobblr_list_workspaces` stays hand-written: it is the ONLY tool that is not
 *  workspace-scoped (it answers "which workspaces?"), so it has no entry in a
 *  registry whose every tool takes a workspace. */
const LIST_WORKSPACES = {
  name: "cobblr_list_workspaces",
  description: "List the workspaces (orgs) this token can access, with slugs + your role. Call first if you don't know the slug.",
  inputSchema: { type: "object", properties: {} },
};

export interface HostedToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A tool that is not a registry tool (code mode's), by what the model is told. */
export interface OutsideTool {
  name: string;
  description: string;
  params: z.ZodRawShape;
}

/** Every tool the hosted endpoint serves, GENERATED from the ONE registry the
 *  in-app chat and the stdio server also read, plus the tools served beside
 *  it. The registry once grew past a hand-kept array of six and everything
 *  added after was invisible to every hosted client (found 2026-08-15); a
 *  second copy of a registry is a second thing to forget. */
export function hostedToolList(outside: readonly OutsideTool[]): HostedToolSpec[] {
  const scoped = (shape: z.ZodRawShape) => {
    const schema = jsonSchemaOf(shape) as { type: string; properties?: Record<string, unknown>; required?: string[] };
    // Every tool but the first takes the slug per call (or from ?workspace=),
    // unlike the stdio server.
    return { ...schema, properties: { ...WORKSPACE_PROP, ...(schema.properties ?? {}) } };
  };
  return [
    LIST_WORKSPACES,
    ...outside.map((t) => ({ name: t.name, description: t.description, inputSchema: scoped(t.params) })),
    ...WORKSPACE_TOOLS.map((t) => ({ name: mcpToolName(t.name), description: t.description, inputSchema: scoped(mcpParamsOf(t)) })),
  ];
}
