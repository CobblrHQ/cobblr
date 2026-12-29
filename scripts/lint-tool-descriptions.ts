#!/usr/bin/env tsx
// A tool's description is sent to the model on EVERY turn, for every tool.
//
// Measured 2026-08-27: the 23 workspace tools cost ~17,700 chars (about 4,400
// input tokens) per turn before the user has said anything, and one of them
// (take_user_to) was 1,570 chars, mostly rationale that belonged in a code
// comment. A description grows one helpful sentence at a time and nothing
// pushes back, so this does: a cap per description and a budget for the set.
// The model needs the sentence that lets it CHOOSE the tool and CALL it; the
// why goes in a comment above it, where the next engineer reads it for free.
//
// Runtime import on purpose: take_user_to's description is built from
// ESCORT_DESTINATIONS at load time, so a text scan would under-count it.
//
//   npx tsx scripts/lint-tool-descriptions.ts
import { WORKSPACE_TOOLS } from "../packages/workspace-tools/src/index.js";
import { charsOf, largestTools, overBudget, readServerSources, registryChars, servedLists, toolsNoListHolds, type Door, type DoorBudget } from "./lib/served-tools.ts";

const MAX_DESCRIPTION_CHARS = 1000;
// Raised from 17,000 to 17,300 on 2026-09-28 for things_of_person (300 chars,
// the smallest description that lets a model pick it), a capability the owner
// asked for (#3787: "what does Alex own"). The set had 23 chars of room, so any
// new tool needed this; the next one should first make room by tightening.
// Raised to 17,450 on 2026-10-20 (#7589): list_records' group_by and
// group_keys went out as "any object" and now say the fields they take,
// which is what lets a schema-following model call them at all. Its two
// descriptions were tightened first; the shape itself is the rest.
// Raised to 17,530 on 2026-12-17 (#9910): invoke_action takes the owner's
// `authorization` ({words, request_id}) so an assistant the owner allowed can
// start a print on their words. invoke_action's own text was tightened first
// (it is 160 chars shorter apart from that field); the 80 left is the field.
// Raised to 17,600 on 2026-12-18 (#9949): take_user_to gains the notifications
// destination (a person's own channels), the one line its covered_by lint
// requires; its wording was kept to the shortest the lint allows.
// Raised to 18,100 on 2026-12-23 (#10067): what_happened, the one call that
// answers "why did that happen", which the owner asked for. Its description
// and fields were cut to what choosing and calling it need first.
const MAX_TOTAL_SCHEMA_CHARS = 18_100;
// Tools sent only when the workspace can use them (`sentWhen`) are not on
// every turn, so they have their own, smaller budget instead of taking room
// from the set that is. The service tools (list_services, invoke_service,
// get_service_job, #4034) go out only where a service capability is
// connected. A conditional tool still pays when it is sent, so it is capped.
// Station review adds 938 characters only for a person with a station. Its
// three reads cover setup, paged history and a whole session for Cobb and MCP.
const MAX_CONDITIONAL_SCHEMA_CHARS = 2_350;
// A module's own tools (`module`) go out only where that module is on, so they
// are not the kernel's every-turn cost and do not crowd it: each module's set
// has a cap of its own instead. Before this, the every-turn set held the laser
// floor's reads for a workspace with no laser, and sat 51 chars under its
// budget, so the next module tool anywhere turned an unrelated PR red.
const MAX_MODULE_SCHEMA_CHARS = 4_000;
// What each server sends beyond the registry's own words (#9933), so that with
// the budgets above every character of every served list is under one. (Written
// as jsonSchemaOf writes it: the stdio server's MCP library adds a $schema line
// and length limits of its own to each tool, which are not counted.)
//
// beside includes code mode at every door, including chats whose models can
// run scripts. Main added progress instructions after the original snapshot:
// allow 3,000 characters for those tools (and the hosted workspace list), and
// 14,000 for stdio's authoring, driving and script tools. CI prints the actual
// sizes; these caps leave room for the newer progress instructions without
// relaxing the registry's own caps or the repeated per-tool additions.
const SERVED_BUDGETS: Record<Door, DoorBudget> = {
  "chat on Ask": { beside: 3_000, addedToRead: 0, addedToWrite: 68 },
  "chat on Auto": { beside: 3_000, addedToRead: 0, addedToWrite: 178 },
  "hosted MCP": { beside: 3_000, addedToRead: 142, addedToWrite: 407 },
  "stdio MCP": { beside: 14_000, addedToRead: 133, addedToWrite: 398 },
};

let bad = 0;
let total = 0;
let conditional = 0;
const perModule = new Map<string, number>();
const everyTurn: Array<{ name: string; chars: number }> = [];
for (const t of WORKSPACE_TOOLS) {
  const chars = registryChars(t);
  if (t.module) perModule.set(t.module, (perModule.get(t.module) ?? 0) + chars);
  else if (t.sentWhen) conditional += chars;
  else {
    total += chars;
    everyTurn.push({ name: t.name, chars });
  }
  if (t.description.length > MAX_DESCRIPTION_CHARS) {
    bad += 1;
    console.error(
      `  ✗ ${t.name}: description is ${t.description.length} chars (cap ${MAX_DESCRIPTION_CHARS}). Keep the sentence a model needs to choose and call it; move the why into a comment above it.`,
    );
  }
}
if (total > MAX_TOTAL_SCHEMA_CHARS) {
  bad += 1;
  console.error(`  ✗ the tool schemas sent on every turn total ${total} chars (budget ${MAX_TOTAL_SCHEMA_CHARS}).`);
  console.error(`    The biggest, where room is to be found (or give a module's tool its module: so it is sent only where the module is on):`);
  for (const t of [...everyTurn].sort((a, b) => b.chars - a.chars).slice(0, 5)) console.error(`      ${String(t.chars).padStart(6)}  ${t.name}`);
}
for (const [mod, chars] of perModule) {
  if (chars > MAX_MODULE_SCHEMA_CHARS) {
    bad += 1;
    console.error(`  ✗ ${mod}'s own tools total ${chars} chars (budget ${MAX_MODULE_SCHEMA_CHARS} per module).`);
  }
}
if (conditional > MAX_CONDITIONAL_SCHEMA_CHARS) {
  bad += 1;
  console.error(`  ✗ the tool schemas sent only when they apply total ${conditional} chars (budget ${MAX_CONDITIONAL_SCHEMA_CHARS}).`);
}
const lists = servedLists();
for (const { door, tools } of lists) {
  for (const t of tools) {
    if (t.mode === null && t.description.length > MAX_DESCRIPTION_CHARS) {
      bad += 1;
      console.error(`  ✗ ${t.name} (${door}): description is ${t.description.length} chars (cap ${MAX_DESCRIPTION_CHARS}). Keep the sentence a model needs to choose and call it; move the why into a comment above it.`);
    }
  }
}
for (const fault of [...overBudget(lists, SERVED_BUDGETS), ...toolsNoListHolds(readServerSources())]) {
  bad += 1;
  console.error(`  ✗ ${fault}`);
}

console.log("  What a turn sends, each list at its longest (every module on, a token with no limits):");
for (const list of lists) console.log(`  ${String(charsOf(list)).padStart(8)} chars  ${String(list.tools.length).padStart(3)} tools  ${list.door}`);
console.log("  The ten largest tools:");
for (const t of largestTools(lists)) console.log(`  ${String(t.chars).padStart(8)} chars  ${t.name} (${t.door})`);

if (bad) {
  console.error(`lint:tool-descriptions FAILED (${bad})`);
  process.exit(1);
}
console.log(`✓ tool-descriptions: ${WORKSPACE_TOOLS.length} registry tools, ${total} schema chars every turn + ${conditional} when they apply + ${[...perModule].map(([m, c]) => `${c} for ${m}`).join(", ")} where on, longest description ${Math.max(...WORKSPACE_TOOLS.map((t) => t.description.length))}; every tool the ${lists.length} served lists send is counted`);
