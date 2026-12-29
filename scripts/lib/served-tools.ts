// The tool lists a model is really sent, each built by the function its server
// builds it with, and what is in no list (#9933).
//
// The tool-description budget counted the registry alone, while the hosted
// endpoint also sent cobblr_list_workspaces, cobblr_run and cobblr_types, and
// the stdio server its authoring and driving tools. Each list here is the
// server's own: chatToolList, hostedToolList and stdioToolList are what the
// chat, the endpoint and the stdio server call. toolsNoListHolds reads the
// servers' source for a tool handed over any other way, so one written beside
// a list cannot go out uncounted.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chatToolList, hostedToolList, jsonSchemaOf, mcpToolName, stdioToolList, WORKSPACE_TOOLS, type WorkspaceTool } from "../../packages/workspace-tools/src/index.js";
import { CODE_MODE_TOOL_WORDS } from "../../packages/code-mode/src/tool-words.js";
import { OWN_TOOL_WORDS, workspaceArg } from "../../packages/mcp-server/src/own-tool-words.js";
import { repoFilesContaining } from "./repo-files.js";

export type Door = "chat on Ask" | "chat on Auto" | "hosted MCP" | "stdio MCP";

export interface ServedTool {
  name: string;
  description: string;
  /** Characters the model is sent for it: name, description and parameters, as
   *  jsonSchemaOf writes them. The chat and the hosted endpoint send exactly
   *  that; the stdio server's MCP library writes the same parameters itself and
   *  adds a little per tool (a $schema line, length limits), which no text here
   *  can shorten and which is not counted. */
  chars: number;
  /** Of those, what this server adds to the registry's own words (a prefix, a
   *  workspace argument, a consent sentence); 0 for a tool of the server's own. */
  added: number;
  /** The registry tool it is, or null for one served beside the registry. */
  mode: WorkspaceTool["mode"] | null;
}

export interface ServedList {
  door: Door;
  tools: ServedTool[];
}

/** What the registry's own words for a tool come to, before a server adds any. */
export function registryChars(t: WorkspaceTool): number {
  return JSON.stringify({ name: t.name, description: t.description, parameters: jsonSchemaOf(t.params) }).length;
}

function listOf(door: Door, sent: ReadonlyArray<{ name: string; description: string }>, registryName: (t: WorkspaceTool) => string): ServedList {
  const registry = new Map(WORKSPACE_TOOLS.map((t) => [registryName(t), t]));
  return {
    door,
    tools: sent.map((s) => {
      const chars = JSON.stringify(s).length;
      const t = registry.get(s.name);
      return { name: s.name, description: s.description, chars, added: t ? chars - registryChars(t) : 0, mode: t ? t.mode : null };
    }),
  };
}

/** Every list, at its longest: every module on, a token with no limits. */
export function servedLists(): ServedList[] {
  const everything = { services: true, "scan-stations": true, scripts: true, modules: null };
  // The tool that applies a plan is for an outside assistant: in the chat the person answers a card.
  const chatScripts = CODE_MODE_TOOL_WORDS.filter((t) => !t.changes).map((t) => ({ name: t.name, description: t.description, parameters: jsonSchemaOf(t.params) }));
  const bare = (t: WorkspaceTool) => t.name;
  const prefixed = (t: WorkspaceTool) => mcpToolName(t.name);
  const stdio = stdioToolList(OWN_TOOL_WORDS, CODE_MODE_TOOL_WORDS, workspaceArg)
    // The title is for the client's own screen; the model is sent the rest.
    .map((t) => ({ name: t.name, description: t.config.description, inputSchema: jsonSchemaOf(t.config.inputSchema) }));
  return [
    listOf("chat on Ask", chatToolList({ read_tools: true, write_mode: "ask" }, everything, chatScripts), bare),
    listOf("chat on Auto", chatToolList({ read_tools: true, write_mode: "auto" }, everything, chatScripts), bare),
    listOf("hosted MCP", hostedToolList(CODE_MODE_TOOL_WORDS), prefixed),
    listOf("stdio MCP", stdio, prefixed),
  ];
}

export const charsOf = (list: ServedList): number => list.tools.reduce((n, t) => n + t.chars, 0);

/** The tools a server sends that its counted list does not hold in the same words. */
export function uncountedTools(sent: ReadonlyArray<{ name: string; description?: string }>, counted: ServedList): string[] {
  const words = new Map(counted.tools.map((t) => [t.name, t.description]));
  return sent.filter((t) => !words.has(t.name) || words.get(t.name) !== t.description).map((t) => t.name);
}

/** The largest tools, each at the door where it is largest. */
export function largestTools(lists: readonly ServedList[], n = 10): Array<{ name: string; door: Door; chars: number }> {
  const seen = new Map<string, { name: string; door: Door; chars: number }>();
  for (const { door, tools } of lists) {
    for (const t of tools) {
      // One tool, whether a door prefixes it or not.
      const key = t.name.replace(/^cobblr_/, "");
      if (t.chars > (seen.get(key)?.chars ?? 0)) seen.set(key, { name: t.name, door, chars: t.chars });
    }
  }
  return [...seen.values()].sort((a, b) => b.chars - a.chars).slice(0, n);
}

export interface DoorBudget {
  /** For the tools this server sends beside the registry, together. */
  beside: number;
  /** For what it adds to one registry tool that reads, and to one that writes. */
  addedToRead: number;
  addedToWrite: number;
}

/** What is over budget in what the servers send beyond the registry's own
 *  words, a sentence each. With the registry's budgets, every character of
 *  every list is under one. */
export function overBudget(lists: readonly ServedList[], budgets: Record<Door, DoorBudget>): string[] {
  const faults: string[] = [];
  for (const { door, tools } of lists) {
    const budget = budgets[door];
    const beside = tools.filter((t) => t.mode === null);
    const chars = beside.reduce((n, t) => n + t.chars, 0);
    if (chars > budget.beside) {
      const biggest = [...beside].sort((a, b) => b.chars - a.chars).slice(0, 5);
      faults.push(`${door}: the tools sent beside the registry total ${chars} chars (budget ${budget.beside}). The biggest: ${biggest.map((t) => `${t.name} ${t.chars}`).join(", ")}.`);
    }
    for (const mode of ["read", "write"] as const) {
      const cap = mode === "read" ? budget.addedToRead : budget.addedToWrite;
      const over = tools.filter((t) => t.mode === mode && t.added > cap);
      const worst = [...over].sort((a, b) => b.added - a.added)[0];
      if (worst) faults.push(`${door}: ${over.length} ${mode} tool(s) are sent with more than ${cap} chars added to the registry's words; ${worst.name} with ${worst.added}. Every such tool pays it on every turn, so shorten what the server adds.`);
    }
  }
  return faults;
}

const HOSTED = "api/src/platform/hosted-mcp.ts";
const CODE_MODE = "packages/code-mode/src/tools.ts";
const STDIO_DIR = "packages/mcp-server/src";
/** The files that are an MCP server: a new one is a list this file must build. */
const SERVERS = [HOSTED, `${STDIO_DIR}/index.ts`, `${STDIO_DIR}/http.ts`];

export interface ServerSources {
  hosted: string;
  codeMode: string;
  /** Each source file of the stdio server, by name. */
  stdio: Record<string, string>;
  /** Files that create an MCP server or answer tools/list. */
  servers: string[];
}

const isTest = (f: string) => /\.test\.\w+$/.test(f) || /(^|\/)(tests|testing|e2e|scripts)\//.test(f);

export function readServerSources(root = "."): ServerSources {
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const stdio = readdirSync(join(root, STDIO_DIR)).filter((f) => f.endsWith(".ts") && !isTest(f));
  const code = ["*.ts", "*.mjs", "*.js"];
  return {
    hosted: read(HOSTED),
    codeMode: read(CODE_MODE),
    stdio: Object.fromEntries(stdio.map((f) => [f, read(`${STDIO_DIR}/${f}`)])),
    servers: [...new Set(["new McpServer(", '"tools/list"'].flatMap((needle) => repoFilesContaining(needle, code, root)))].filter((f) => !isTest(f)),
  };
}

/** The stdio server's two loops, up to the call that registers. A loop over
 *  anything else, or a spec made of anything else, is in no count. */
const COUNTED_LOOPS = [
  "for (const codeTool of CODE_MODE_TOOLS) { if (codeTool.changes && grant.access === \"look\") continue; const spec = stdioToolOf(codeTool, workspaceArg); server",
  "for (const tool of WORKSPACE_TOOLS) { if (!offersWorkspaceTool(tool, grant)) continue; const spec = stdioRegistryTool(tool, workspaceArg); server",
];

const squeezed = (s: string) => s.replace(/\s+/g, " ").trim();

/** Where a server hands the model a tool that is in no counted list, a
 *  sentence each. Read from the source, so a tool added to one server beside
 *  its list is refused without loading that server. */
export function toolsNoListHolds(src: ServerSources): string[] {
  const faults: string[] = [];
  const exactly = (file: string, text: string, name: string, want: string) => {
    const got = squeezed(new RegExp(`export const ${name}\\b[^=]*=\\s*([^;]+);`).exec(text)?.[1] ?? "nothing");
    if (got !== want) faults.push(`${file}: ${name} is \`${got.slice(0, 120)}\`, not \`${want}\`, so a tool can be in it and in no count. Put the tool in the list that function builds.`);
  };
  exactly(HOSTED, src.hosted, "HOSTED_MCP_TOOLS", "hostedToolList(CODE_MODE_TOOLS)");
  exactly(CODE_MODE, src.codeMode, "CODE_MODE_TOOLS", "CODE_MODE_TOOL_WORDS.map((t) => ({ ...t, run: RUNS[t.name] }))");
  // A tool spec written in the endpoint's own file is one its list does not hold.
  if (/\binputSchema\s*:/.test(src.hosted)) faults.push(`${HOSTED}: a tool is written here by hand (\`inputSchema:\`), so it is in no count. Put it in hostedToolList (packages/workspace-tools/src/hosted-tool-list.ts).`);

  for (const [file, text] of Object.entries(src.stdio)) {
    const at = `${STDIO_DIR}/${file}`;
    for (const m of text.matchAll(/\.(?:registerTool|tool)\s*\(/g)) {
      const call = /^\s*([^,]+),\s*([^,]+),/.exec(text.slice(m.index! + m[0].length));
      const name = squeezed(call?.[1] ?? "");
      const config = squeezed(call?.[2] ?? "");
      const own = /^"(cobblr_[a-z0-9_]+)"$/.exec(name)?.[1];
      if (own && own in OWN_TOOL_WORDS && config === `OWN_TOOL_WORDS.${own}`) continue;
      if (name === "spec.name" && config === "spec.config") {
        const before = squeezed(text.slice(0, m.index));
        if (COUNTED_LOOPS.some((loop) => before.endsWith(loop))) continue;
        faults.push(`${at}: a tool is registered from a \`spec\` that is not one of the two loops stdioToolList counts, so it is in no count. The loops are COUNTED_LOOPS in scripts/lib/served-tools.ts.`);
        continue;
      }
      faults.push(`${at}: ${name.slice(0, 80) || "a tool"} is registered with words written there, so it is in no count. Put its words in own-tool-words.ts and register it with OWN_TOOL_WORDS.`);
    }
  }
  for (const f of src.servers) {
    if (!SERVERS.includes(f)) faults.push(`${f} is an MCP server this lint does not know, so its tools are in no count. Build its list in scripts/lib/served-tools.ts.`);
  }
  return faults;
}
