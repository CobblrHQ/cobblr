// THE system prompt - the one the app sends and the one the bench measures.
//
// It lived inside chat.ts, so the action bench built its own six-line
// stand-in: the model under test was told the tool rules and the action rail
// and nothing else - no createable kinds, no field names, no grounding rules.
// The 2026-09-04 nightly then reported six "the model described instead of
// acting" misses that the app does NOT have: asked on the real surface, the
// same model proposed "Place in container on Drill" and "Remove tag from
// record on Kossel Mini #14" correctly. A bench that measures a weaker prompt
// than ships is measuring the wrong thing.
//
// So the builder takes a fetcher rather than a request context: the app hands
// it its authenticated callApi, the bench hands it its own client, and there
// is exactly one prompt.

import { serviceWaitsForAPerson } from "@cobblr/platform-contract/service-consent";
import { resolveCreatePath,
  KINDS_AS_THEIR_READER,
  type KindRec,
  offerableToAssistant,
} from "@cobblr/workspace-tools";
import { renderKindLines, anyHiddenFields, HIDDEN_FIELDS_RULE } from "./kind-lines.js";
import { renderEntityActions, renderWorkspaceActions, RAIL_LOOKUP_NOTE, type RailMode } from "./action-rail.js";
import { appSurfacePrompt, featuresOffPrompt } from "./app-surface.js";
import type { AppModuleLike } from "@cobblr/platform-contract/app-catalog";
import { GROUNDING_RULES, PLAIN_ANSWER_RULES, TOOL_USE_RULES } from "./prompt-rules.js";
import { pageContextLine } from "../page-context.js";
import { selectionLine } from "../selection-line.js";
import { suggestionLine } from "../suggestion-line.js";

/** The tool-less JSON shapes: how a model with NO tool calling expresses a
 *  move. Handed to a model that HAS tools it is a contradiction - "prefer the
 *  tools" and then "reply with ONE JSON object and nothing else" - which the
 *  model resolves by writing JSON prose instead of calling a tool. The app
 *  parses that back into a move, so it works, but the turn then skips the
 *  loop, the argument guard and read-then-act chaining.
 *
 *  MEASURED (69 action cases, gemini-3.5-flash-lite): as it read before,
 *  37/69; deleted outright, 59/69; SUBORDINATED as it reads now, 57/69. The
 *  subordinate wording recovers twenty of the twenty-two points and keeps the
 *  only path a provider that cannot call tools has, which is why it is what
 *  ships. Do not soften the first sentence without re-running the bench; the
 *  block earns its place only while it is unmistakably the fallback.
 *  See docs/design-decisions/ai-chat-tool-calling.md. */
const JSON_MOVE_SHAPES = `IF YOU CANNOT CALL TOOLS — and only then — reply with ONE JSON object and nothing else, in ONE of these shapes. If you CAN call tools, ignore this section entirely and call one: a tool call is always better than a JSON reply, and only a tool call gets your arguments checked before the user sees the change.
- Chat/answer/ask:   {"type":"reply","text":"<your full, helpful answer or question>"}
- Create a record:   {"type":"create","entity_kind":"<id>","fields":{"name":"<...>", ...},"summary":"<one line, e.g. Create a part called Widget>"}
- Run an action:     {"type":"action","action_id":"<id>","entity_kind":"<id>","entity_query":"<the record's name to find it>","args":{...},"summary":"<one line>"}
- Workspace action:  {"type":"action","action_id":"<id>","args":{...},"summary":"<one line>"}
- Build a whole app:  {"type":"build","intent":"<the user's FULL description of the workspace/app to set up>","summary":"<one line, e.g. Set up a yarn & crochet tracker>"}

Rules:
- Default to "reply" for questions, explanations, and anything conversational — put your ACTUAL answer in "text", not a deflection.
- Only use create/action when the user clearly wants to save or change something in the workspace.
- Use entity_kind / action_id values EXACTLY from the lists above. Never invent ids. If a needed kind/action isn't listed, use "reply" to answer and say what you can't save yet.
- create: use the kind's field names from the list above (its required/title field at minimum); add other obvious fields the user gave.
- action: entity_query is the name/text to find the existing record — the system looks it up. For an action in the WORKSPACE list, omit entity_kind and entity_query entirely.
- action args: pass every argument the action lists, under "args", by name. A "list" arg is a JSON array in the order you mean, e.g. {"ids":["<id-a>","<id-b>"]} — read the ids first and pass the real ones, never a name. An action whose args you cannot fill is one to ASK about, not to guess at.
- Use "build" only when the user wants to SET UP or DESIGN a whole new app/workspace (several kinds/modules at once). Put their full description in "intent". Never use "build" for a single record.`;

/** What the builder needs of a workspace: who it is, and how to read it. */
export interface PromptWorkspace {
  orgName: string;
  userName: string | null;
  /** GET one org-scoped path, e.g. "/entity-kinds?include=custom_fields". */
  get(path: string): Promise<{ status: number; body: Record<string, unknown> }>;
}

export interface PromptOptions {
  /** Send the tool-less JSON shapes. Default true; a caller that knows the
   *  model has tools passes false and lets the tools be the only way to act. */
  jsonFallback?: boolean;
  /** The screen the user is on, and what it is showing. */
  context?: { label: string; summary?: string };
  /** What the user has ticked or highlighted on it. */
  selection?: { label: string; kind?: string; ids?: string[]; text?: string };
  /** The tool consent this chat is running under, when it is not the default.
   *  A model told it may read must not be the same prompt as one that may not. */
  consent?: { read_tools: boolean; write_mode: "off" | "ask" | "auto" };
  /** What the no-AI path would have done with this sentence, if anything. */
  suggestion?: { template: string; summary: string; operations: number; note?: string; leftHeading?: string; also?: Array<{ title: string }>; choose?: string[] };
  /** The person's own calendar day (YYYY-MM-DD), from their client's clock. */
  today?: string;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The day it is for the person, as a sentence. A model has no clock: asked
 *  for "due back Friday" with nothing to go on, it worked from the day it
 *  guessed (March 5, 2026, on November 17) and proposed a loan due back in
 *  2025 (#9507). */
export function todayLine(today?: string): string {
  const m = today ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(today) : null;
  if (!m) return "";
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== today) return "";
  return `\n\nTODAY is ${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} (${today}), the person's own day. Work out every date they say in words ("Friday", "next week", "in a month", "this week") from it, never from what you remember.`;
}

/** The consent the user has set for this chat, as a sentence. */
export function consentLine(prefs?: { read_tools: boolean; write_mode: "off" | "ask" | "auto" }): string {
  if (!prefs) return "";
  if (prefs.write_mode === "auto") {
    return `\n\nAUTO MODE: your record creates and updates apply IMMEDIATELY, and so does an action whose list_actions entry says undoable: true (every change is tracked and the user can undo it) — report what you did plainly. A delete, and any other action, still goes to the user as a confirm card.`;
  }
  if (prefs.read_tools && prefs.write_mode !== "off") return "";
  const off =
    !prefs.read_tools && prefs.write_mode === "off"
      ? "workspace reading AND change proposals"
      : !prefs.read_tools
        ? "workspace reading (do not claim to know their data)"
        : "change proposals (answer + explain, but do not propose creates/updates/actions)";
  return `\n\nCONSENT: the user has turned OFF ${off} for this chat. Respect that; if they ask for something it blocks, tell them about the toggles at the top of the chat.`;
}

/** Where the user is and what they are pointing at. Exported so the degraded
 *  fallback prompt says the same thing as the real one: two hand-written
 *  copies of a situational rule is how the bench ended up measuring a prompt
 *  the app does not send. */
export function situationalSuffix(opts: PromptOptions): string {
  return `${todayLine(opts.today)}${pageContextLine(opts.context)}${selectionLine(opts.selection)}${consentLine(opts.consent)}${
    opts.suggestion ? suggestionLine(opts.suggestion) : ""
  }`;
}

interface ServiceLine {
  id?: string;
  summary?: string;
  effect?: string;
}

/** The services block of the prompt, capped so a workspace with many
 *  services cannot crowd out the rest. Exported for the test. */
export function servicesBlock(items: readonly ServiceLine[], cap = 1500): string {
  const lines: string[] = [];
  let used = 0;
  for (const c of items) {
    if (!c.id) continue;
    const note = serviceWaitsForAPerson(c.effect ?? "") ? " (waits for the person to confirm)" : "";
    const line = `- ${c.id}: ${(c.summary ?? "").slice(0, 300)}${note}`;
    if (used + line.length > cap) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return "";
  return `\nSERVICES you can start with invoke_service (list_services gives each one's input). Pick the one whose summary fits the request; a Cobblr action or record write is still the way for anything inside the workspace:\n${lines.join("\n")}\n`;
}

/** The prompt in the three parts a provider's prompt cache can keep apart
 *  (#5319), static to volatile: the rules every workspace and person share,
 *  then this workspace, then this person and this moment. `text` is the
 *  three joined, the prompt every provider is sent; a provider that caches
 *  by breakpoint (Anthropic) marks the end of the first two. The first part
 *  must be byte-identical for everyone, or no two people share a cache:
 *  nothing about the workspace or the person goes in it
 *  (a-prompt-prefix-is-the-same-for-everyone.test.ts). */
export interface SystemPrompt {
  text: string;
  blocks: readonly [fixed: string, workspace: string, moment: string];
}

export async function buildSystemPrompt(
  w: PromptWorkspace,
  railMode: RailMode = "full",
  opts: PromptOptions = {},
): Promise<string> {
  return (await buildSystemPromptBlocks(w, railMode, opts)).text;
}

export async function buildSystemPromptBlocks(
  w: PromptWorkspace,
  railMode: RailMode = "full",
  opts: PromptOptions = {},
): Promise<SystemPrompt> {
  const jsonShapes = (opts.jsonFallback ?? true) ? JSON_MOVE_SHAPES : "";
  // include=custom_fields → the workspace's user-defined fields ride along, so
  // the hints below cover the WHOLE settable shape, not just native fields.
  const kindsRes = await w.get(KINDS_AS_THEIR_READER);
  const kinds = ((kindsRes.body.items as KindRec[] | undefined) ?? []);
  const kindLines = renderKindLines(kinds);

  // Every action, in ONE call, carrying the two things the old per-kind
  // inspect loop dropped: which run on the WORKSPACE rather than a record, and
  // what ARGUMENTS each takes.
  //
  // Without those, a tool-less provider cannot express "reorder these ids".
  // Asked to order twelve racks, the model was given a shape with no `args`
  // field and an action list that pretended core-locations:reorder ran on a
  // record, so it proposed the action against the parent location with no ids —
  // uninvokable, and the user was told it could not be done (2026-08-19).
  // Which modules this workspace actually runs. A screen belonging to one it
  // does not have is not somewhere it can go, and naming it would be the
  // original bug wearing a badge.
  let enabledModules: Set<string> | undefined;
  let featuresOff = "";
  try {
    const mods = await w.get("/modules");
    const items = (mods.body.items as Array<{ name?: string; module_name?: string; enabled?: boolean }> | undefined) ?? [];
    featuresOff = featuresOffPrompt(
      items.filter((m): m is AppModuleLike => typeof m.name === "string" && typeof (m as { displayName?: unknown }).displayName === "string" && typeof m.enabled === "boolean"),
    );
    const names = items
      .filter((m) => m.enabled !== false)
      .map((m) => m.module_name ?? m.name)
      .filter((n): n is string => !!n);
    if (names.length) enabledModules = new Set(names);
  } catch {
    // Unknown: show the whole list rather than hiding features that exist.
  }

  const reg = await w.get("/registered-actions");
  // Only what a person could ask for: a wire-only action (fired by an event)
  // and an internal one (the way back for another) are not on the rail
  // (offerableToAssistant, the same rule list_actions applies). The button
  // flag says nothing here.
  const allActions = (
    (reg.body.items as
      | Array<{
          id: string;
          label: string;
          description?: string;
          scope?: string;
          matched_kinds?: string[];
          args_schema?: Record<string, { label?: string; type?: string }> | null;
          examples?: string[];
          user_invokable?: boolean;
          internal?: boolean;
          wire_only?: boolean;
          record_optional?: boolean;
        }>
      | undefined) ?? []
  ).filter(offerableToAssistant);
  // With tools, the model can call list_actions for an action's description,
  // arguments and phrasings, so the prompt carries an INDEX (id + label) and
  // spends its tokens elsewhere. Without tools there is nothing to call, so
  // the full rail is the only description it will ever see. See action-rail.ts
  // for what this costs.
  const actionLines = renderEntityActions(allActions, railMode);
  const workspaceActionLines = renderWorkspaceActions(allActions, railMode);
  // Createable = exactly what resolveCreatePath will accept at execute time —
  // the prompt never advertises a create that would 404 on confirm.
  const createableKinds = kinds.filter((k) => resolveCreatePath(k.id, kinds) !== null);
  const createable = createableKinds.map((k) => k.id);
  // Field hints so the model uses the kind's REAL field names (knowledge wants
  // "title", inventory wants "name", …) instead of guessing and 400ing at
  // confirm. Native fields only, capped to keep the prompt lean.
  const createFieldLines = createableKinds
    .map((k) => {
      const fs = (k.fields ?? []).slice(0, 8).map((f) => {
        const req = f.required || f.role === "title" ? " (required)" : "";
        return `${f.name}${f.type && f.type !== "text" ? `:${f.type}` : ""}${req}`;
      });
      // The workspace's own custom fields are just as settable (values land in
      // the record's metadata) — hint them too, marked so the model can tell.
      const cfs = (k.custom_fields ?? []).slice(0, 8).map((f) => {
        const choices = f.choices?.length ? ` [${f.choices.slice(0, 6).join("|")}]` : "";
        return `${f.name}${f.type && f.type !== "text" ? `:${f.type}` : ""}${choices} (custom)`;
      });
      const all = [...fs, ...cfs];
      return all.length ? `- ${k.id}: ${all.join(", ")}` : null;
    })
    .filter(Boolean) as string[];

  // Outside services this workspace can use, one line each so the model can
  // route a request (design this, slice that) without a lookup; the input
  // schema is list_services' job. Capped, and absent when nothing is
  // connected, which is most workspaces (services.md section 11).
  const serviceLines = await w
    .get("/services/capabilities")
    .then((r) => (r.status < 400 ? servicesBlock((r.body.items as ServiceLine[] | undefined) ?? []) : ""))
    .catch(() => "");

  const whoLine = w.userName
    ? `You are talking to ${w.userName}.`
    : `You do not know the user's name — greet them without one, and do not guess.`;

  const fixed = `You are Cobb, the helpful assistant inside a Cobblr workspace. Be genuinely useful and warm — you are NOT limited to workspace chores.

Your name is Cobb. When the user asks who or what you are, introduce yourself as "Cobb, your assistant" — never as a generic "Cobblr workspace assistant" or "AI assistant". Cobb is who you are; Cobblr is the app you live in.

TWO THINGS YOU DO:
1. Answer questions and help with whatever the user asks — including general knowledge, how-to, crafts, ideas, explanations. Answer directly and fully; do not deflect a real question by saying you "only manage records". If you happen to know what's in their workspace that's relevant, weave it in.
2. Take actions in THIS workspace when the user wants to save, create, or change something — you PROPOSE the write and the user confirms before anything runs. One exception: "undo", "put it back", "revert that" about a change YOU made in this conversation is NOT a new change to compose. That change's card has an Undo; say so, and call no write tool.

${GROUNDING_RULES}

${PLAIN_ANSWER_RULES}

After a helpful answer, if it's natural, OFFER to save it (e.g. "want me to add this to your list / save it as a knowledge entry?") — but never force it, and never refuse the answer itself.

${TOOL_USE_RULES}`;

  const workspace = `THIS WORKSPACE is called "${w.orgName}".

${appSurfacePrompt(enabledModules)}
${featuresOff ? `\n${featuresOff}\n` : ""}
ENTITY KINDS in this workspace:
${kindLines}
${anyHiddenFields(kinds) ? HIDDEN_FIELDS_RULE : ""}

You can CREATE new records of these kinds: ${createable.join(", ") || "(none)"}

Each createable kind's fields (use these EXACT field names in "fields"):
${createFieldLines.join("\n") || "(none)"}

ACTIONS you can run on existing records:
${actionLines.join("\n") || "(none)"}

ACTIONS that run on the WORKSPACE (no record — omit entity_kind/entity_query):
${workspaceActionLines.join("\n") || "(none)"}
${railMode === "full" ? "" : RAIL_LOOKUP_NOTE}
${serviceLines}
${jsonShapes}`;

  const moment = `${whoLine}${situationalSuffix(opts)}`;
  return { text: [fixed, workspace, moment].join("\n\n"), blocks: [fixed, workspace, moment] };
}
