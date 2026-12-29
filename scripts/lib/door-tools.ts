// What each door offers an assistant, read from the source each door builds
// its list from: Cobb's chat, the hosted MCP endpoint, the stdio server. Code
// mode is one feature behind every door (#10145), and a tool one door has and
// another does not is there on purpose or not at all: ONE_DOOR_TOOLS is the
// purpose, said once.
import { readFileSync } from "node:fs";
import { chatToolList, hostedToolList, WORKSPACE_TOOLS } from "../../packages/workspace-tools/src/index.js";

export type Door = "chat" | "hosted" | "stdio";
export const DOORS: readonly Door[] = ["chat", "hosted", "stdio"];

const CHAT = "modules/core-ai/src/api/chat.ts";
const HOSTED = "api/src/platform/hosted-mcp.ts";
const STDIO = "packages/mcp-server/src/tools.ts";
const CODE_MODE = "packages/code-mode/src/tool-words.ts";
const CODE_MODE_RUNS = "packages/code-mode/src/tools.ts";

const AUTHORING = "building a bundle by hand in a coding session on the person's own machine; in the app the Build screen and Cobb's build card do this job, and the hosted endpoint is for using a workspace, not writing for it";
const DRIVING = "moves a window the person has open, from an assistant on their own machine; Cobb is already in that window and has take_user_to, and a remote assistant is not beside the screen";

/** Every tool not offered at all three doors: where it is, and why only there. */
export const ONE_DOOR_TOOLS: Record<string, { doors: readonly Door[]; why: string }> = {
  list_workspaces: { doors: ["hosted", "stdio"], why: "a token can reach several workspaces and has to pick one; Cobb is opened inside one" },
  apply_plan: { doors: ["hosted", "stdio"], why: "an outside assistant agrees to its script's plan with this, held to its token; in the chat the plan is a card, and only the person answers it" },
  list_templates: { doors: ["stdio"], why: AUTHORING },
  match_template: { doors: ["stdio"], why: AUTHORING },
  get_template: { doors: ["stdio"], why: AUTHORING },
  authoring_context: { doors: ["stdio"], why: AUTHORING },
  authoring_compile: { doors: ["stdio"], why: AUTHORING },
  authoring_candidate: { doors: ["stdio"], why: AUTHORING },
  authoring_repair_prompt: { doors: ["stdio"], why: AUTHORING },
  authoring_apply: { doors: ["stdio"], why: AUTHORING },
  authoring_list_drafts: { doors: ["stdio"], why: AUTHORING },
  authoring_get_draft: { doors: ["stdio"], why: AUTHORING },
  validate_bundle: { doors: ["stdio"], why: AUTHORING },
  install_bundle: { doors: ["stdio"], why: AUTHORING },
  drive_request_window: { doors: ["stdio"], why: DRIVING },
  drive_navigate: { doors: ["stdio"], why: DRIVING },
  drive_point: { doors: ["stdio"], why: DRIVING },
  drive_observe: { doors: ["stdio"], why: DRIVING },
};

const bare = (name: string): string => name.replace(/^cobblr_/, "");

export type ReadFile = (path: string) => string;
export const readFromTree: ReadFile = (path) => readFileSync(path, "utf8");

/** The text from where `start` matches to the first line that closes it. */
function block(src: string, start: RegExp, path: string): string {
  const at = src.search(start);
  if (at < 0) throw new Error(`${path}: ${String(start)} is gone; tell scripts/lib/door-tools.ts where this door builds its list now`);
  const rest = src.slice(at);
  const end = rest.search(/\n(?:\}|\];?)[^\n]*(?:\n|$)/);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Tools written out by hand in a door's own list. */
const byHand = (src: string): string[] => [...src.matchAll(/\bname:\s*["'`]([a-z][a-z0-9_]+)["'`]/g)].map((m) => bare(m[1]!));

/** A tool a door's list drops by its name, which is one door having less. */
const dropped = (src: string): string[] => [...src.matchAll(/\bname\s*!==\s*["'`]([a-z][a-z0-9_]+)["'`]/g)].map((m) => bare(m[1]!));

export function codeModeNames(read: ReadFile = readFromTree): string[] {
  const names = byHand(block(read(CODE_MODE), /^export const CODE_MODE_TOOL_WORDS\b/m, CODE_MODE));
  if (names.length === 0) throw new Error(`${CODE_MODE}: no tool found in CODE_MODE_TOOL_WORDS`);
  return names;
}

/** Code mode's tools the chat has: all but the ones marked `changes: true`,
 *  as CHAT_CODE_TOOLS filters them. */
function chatCodeModeNames(read: ReadFile): string[] {
  const src = read(CODE_MODE);
  if (!/^export const CHAT_CODE_TOOLS\b[^=]*= CODE_MODE_TOOLS\.filter\(\(t\) => !t\.changes\);$/m.test(read(CODE_MODE_RUNS))) throw new Error(`${CODE_MODE_RUNS}: CHAT_CODE_TOOLS is built another way; tell scripts/lib/door-tools.ts how`);
  const each = block(src, /^export const CODE_MODE_TOOL_WORDS\b/m, CODE_MODE).split(/(?=\bname:\s*["'`]cobblr_)/);
  return each.filter((t) => !/\bchanges: true\b/.test(t)).flatMap(byHand);
}

export function toolsAt(door: Door, read: ReadFile = readFromTree): Set<string> {
  const registry = WORKSPACE_TOOLS.map((t) => t.name);
  const code = codeModeNames(read);
  if (door === "hosted") {
    const src = read(HOSTED);
    const list = /^export const HOSTED_MCP_TOOLS\b[\s\S]*?;$/m.exec(src)?.[0];
    if (!list) throw new Error(`${HOSTED}: HOSTED_MCP_TOOLS is gone; tell scripts/lib/door-tools.ts where this door builds its list now`);
    const from = /\bhostedToolList\(/.test(list) ? hostedToolList([]).map((t) => bare(t.name)) : [];
    return new Set([...from, ...(/\bCODE_MODE_TOOLS\b/.test(list) ? code : []), ...byHand(list)].filter((n) => !dropped(list).includes(n)));
  }
  if (door === "chat") {
    const list = block(read(CHAT), /^export function toolDefsFor\b/m, CHAT);
    const from = /\bchatToolList\(/.test(list) ? chatToolList({ read_tools: true, write_mode: "ask" }, { services: true, "scan-stations": true, scripts: true, modules: null }).map((t) => t.name) : [];
    return new Set([...from, ...(/\bCHAT_CODE_TOOLS\b/.test(list) ? chatCodeModeNames(read) : []), ...byHand(list)].filter((n) => !dropped(list).includes(n)));
  }
  const src = read(STDIO);
  const own = [...src.matchAll(/\bregisterTool\(\s*["'`](cobblr_[a-z0-9_]+)["'`]/g)].map((m) => bare(m[1]!));
  return new Set([...(/\bof WORKSPACE_TOOLS\b/.test(src) ? registry : []), ...(/\bof CODE_MODE_TOOLS\b/.test(src) ? code : []), ...own]);
}

/** Every difference between the doors that has no reason, or a reason that no
 *  longer matches where the tool is. Empty is a pass. */
export function doorDifferences(read: ReadFile = readFromTree, meant: typeof ONE_DOOR_TOOLS = ONE_DOOR_TOOLS): string[] {
  const at = new Map(DOORS.map((d) => [d, toolsAt(d, read)] as const));
  const all = new Set([...at.values()].flatMap((s) => [...s]));
  const out: string[] = [];
  for (const name of [...all].sort()) {
    const has = DOORS.filter((d) => at.get(d)!.has(name));
    const listed = meant[name];
    if (has.length === DOORS.length) {
      if (listed) out.push(`${name} is at every door now; take it off ONE_DOOR_TOOLS`);
      continue;
    }
    const where = has.join(" and ");
    if (!listed) out.push(`${name} is offered at ${where} only. Put it in the registry (packages/workspace-tools), or list it in ONE_DOOR_TOOLS with why the other door cannot have it`);
    else if (listed.doors.join() !== has.join()) out.push(`${name} is offered at ${where}, and ONE_DOOR_TOOLS gives a reason for ${listed.doors.join(" and ")}`);
  }
  for (const [name, m] of Object.entries(meant)) {
    if (!all.has(name)) out.push(`${name} is in ONE_DOOR_TOOLS and at no door; take it off`);
    if (m.why.trim().length < 20) out.push(`${name} is in ONE_DOOR_TOOLS without a reason`);
  }
  return out;
}
