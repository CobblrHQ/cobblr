// Ask Cobb "basic mode" — the no-AI floor, now per-workspace + trainable.
// When a workspace has no AI provider, the chat calls POST /basics/answer and
// gets a lexical, deterministic answer from the EFFECTIVE ruleset: the built-in
// catalog (basics-catalog.ts) overlaid with this workspace's overrides + custom
// rules (core_ai_basics). Owners/admins manage the rules here; matching + the
// list are member-visible. No provider, no cost, no dead-end.
//
// See docs/design-decisions/no-ai-chat-training.md.

import { LISTS_TOKEN, addableLists, withTheirLists, type ListKind } from "../their-lists.js";
import { BASICS_MESSAGE_MAX, BasicPriorSchema } from "@cobblr/platform-contract/basics-limits";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { Router, type Request } from "express";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { groupWritesByRequest } from "./group-writes.js";
import { z } from "zod";
import { sql } from "kysely";
import { PLATFORM_OWNER, platform, pluralise, countOf } from "@cobblr/platform-contract";
import { tenantDb, tenantContext, sessionUserId } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { matchBasics, normalize } from "../basics-match.js";
import { CONTROL_KEYS, actReply, resolveControlAct } from "../control-context.js";
import { COMPUTED_COMMANDS, commandsFor, fromModule, insteadSaid } from "../computed-commands.js";
import { readerOf } from "../command-reader.js";
import { CHOICE, commandIdOf, offerOf } from "../command-offer.js";
import type { CodePlan } from "./plan-card.js";
import type { ModuleComputedCommand } from "@cobblr/platform-contract/module-commands";
import { getTool, KINDS_AS_THEIR_READER, type WorkspaceApi } from "@cobblr/workspace-tools";
import { bindCommand, deriveCommand, oneAtATimeReply, splitInstructions, type LearnedCommand, type Operation, writeOf, sayCommand, offerReply } from "../learned-commands.js";
import { readQuestionOf, dueSaid, MIN_PEEK_LENGTH, type DueEvent, type KindWords } from "../live-answers.js";
import { addDays, dayHere } from "@cobblr/platform-contract/day";
import { countQuestionOf, phraseCountText, phraseMostOf, type KindFields, type CountResult } from "../count-answers.js";
import { performWrite, performWrites, bulkMessage, touchedBy, type WriteOutcome } from "./chat-ledger.js";
import { namedRecords } from "@cobblr/platform-contract/record-mentions";
import { chatWorkspaceApi, ctxOf } from "./chat.js";
import {
  loadEffectiveRules,
  toMatchable,
  nextCustomPosition,
  isBuiltinKey,
  builtinDefaultPosition,
} from "../basics-store.js";
import { optionalField, optionalText } from "@cobblr/platform-contract/optional-fields";
import { saidWithChanges } from "./what-changed.js";

export const basicsRouter = Router({ mergeParams: true });

/** The written-down floor, offered before the message is even sent. Stricter on
 *  purpose than the send path: a rule qualifies only on a MULTI-WORD phrase,
 *  because a one-word trigger like "help" or "options" fires partway through
 *  half the sentences anyone types, and a bubble that appears every third
 *  keystroke is noise however true it is. */
const MIN_PEEK_RULE_SCORE = 2;

/** The lists a person can add to in this workspace, as an answer names them. */
async function listsHere(wsApi: ReturnType<typeof chatWorkspaceApi>, message: string): Promise<string[]> {
  const res = await wsApi.request("GET", KINDS_AS_THEIR_READER).catch(() => null);
  return addableLists(((res?.body.items as ListKind[] | undefined) ?? []), message);
}

async function guideAnswerFor(
  db: ReturnType<typeof tenantDb>,
  message: string,
  aiOn: boolean,
  lists: readonly string[],
): Promise<string | null> {
  const rules = toMatchable(await loadEffectiveRules(db));
  const found = matchBasics(message, rules, { aiOn, offering: true });
  if (!found.matched) return null;
  const m = { ...found, reply: found.reply ? withTheirLists(found.reply, lists) : found.reply };
  if (m.score >= MIN_PEEK_RULE_SCORE) return m.reply;
  // ...with one exception: a single word that is the WHOLE message is not a
  // fragment of a longer sentence, it is the sentence. "hello" is a complete
  // thing to say and deserves an answer; "hello" inside "hello can you add a
  // rack" does not, and the phrase rule above already withholds it there.
  const whole = normalize(message);
  const rule = rules.find((r) => r.key === m.key);
  return rule?.keywords.some((k) => normalize(k) === whole) ? m.reply : null;
}

const Keywords = z.array(z.string().trim().min(1).max(80)).min(1).max(40);
const AnswerBody = z.object({
  message: z.string().min(1).max(BASICS_MESSAGE_MAX),
  selection_ids: z.array(z.string().max(64)).max(200).optional(),
  /** The prior turn, summarised by the client (which keeps the conversation) so
   *  control words — yes, again, undo — can point at something. Bounded, and
   *  never trusted to act by itself: every act it produces is executed through
   *  endpoints that re-validate (see control-context.ts). */
  prior: BasicPriorSchema.optional(),
});

const BasicCreate = z.object({
  intent: z.string().trim().min(1).max(120),
  keywords: Keywords,
  reply: z.string().trim().min(1).max(4000),
  enabled: z.boolean().optional(),
  // Set to override a built-in (snapshotting its fields); omit for a custom rule.
  builtin_key: optionalField(z.string().min(1)),
});
const BasicUpdate = z.object({
  intent: z.string().trim().min(1).max(120).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  keywords: Keywords.optional(),
  reply: z.string().trim().min(1).max(4000).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  enabled: z.boolean().optional(),
  position: z.number().int().optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
});

// GET /basics — the effective ruleset (built-ins overlaid with overrides + customs).
basicsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const rules = await loadEffectiveRules(tenantDb(req));
    res.json({ rules });
  }),
);

// POST /basics/answer — match a message → reply (chat's no-AI path + the tester).
// AI-REACH: exempt — writes nothing but a count of unanswered questions; it is
// the assistant's own no-AI front door and the owner's tester, not a tool for it
basicsRouter.post(
  "/answer",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const parsed = AnswerBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    // Control words FIRST, when the prior turn gives them something to point
    // at: "go for it" after an offer is the person saying yes, and matching it
    // against learned commands or keyword rules would answer a different
    // question than the one asked. Without a usable prior these fall through
    // to the rules below, whose replies honestly say nothing is queued.
    if (parsed.data.prior) {
      const effectiveForProbe = await loadEffectiveRules(db);
      const probe = matchBasics(parsed.data.message, toMatchable(effectiveForProbe));
      if (probe.matched && probe.key && CONTROL_KEYS.has(probe.key)) {
        const act = resolveControlAct(probe.key, parsed.data.prior);
        if (act) {
          res.json({
            matched: true,
            intent: probe.intent,
            key: probe.key,
            score: probe.score,
            candidates: [],
            reply: actReply(act),
            act,
          });
          return;
        }
      }
    }
    // A COMMAND this workspace taught itself wins over a keyword answer: the
    // keyword rules explain how to do something, and a command just does it.
    // It is offered, never run from here — writing to a workspace needs a
    // person to say yes, and this endpoint answers a keystroke.
    const command = await matchCommand(db, parsed.data.message, tenantContext(req).org.id, {
      wsApi: chatWorkspaceApi(ctxOf(req)),
      ...(parsed.data.selection_ids?.length ? { selectionIds: parsed.data.selection_ids } : {}),
    }).catch(() => null);
    if (command) {
      res.json({
        matched: true,
        intent: "learned command",
        key: null,
        score: 99,
        candidates: [],
        // Said in the person's words ("Add Aran to the yarn weight choices");
        // a command that cannot say it that way is described by what it does,
        // never by a template with its blanks still in it (#7837).
        // A choice is a question, not a thing it can do yet.
        reply: command.pick_one ? `${command.summary}.` : offerReply(command.summary ?? describeOps(command.operations)),
        command: {
          id: command.id,
          template: command.template,
          operations: command.operations.length,
          summary: command.summary ?? describeOps(command.operations),
          // A choice is its options: without them there is nothing to choose.
          ...(command.pick_one ? { pick_one: true, sections: command.sections } : {}),
        },
      });
      return;
    }
    // Two instructions in one sentence bind to no command (#7590). When the
    // first one alone would, say so, rather than a keyword answer about
    // whichever word happened to match.
    const steps = splitInstructions(parsed.data.message);
    if (steps.length > 1 && (await matchCommand(db, steps[0]!, tenantContext(req).org.id).catch(() => null))) {
      res.json({
        matched: true,
        intent: "one instruction at a time",
        key: null,
        score: 99,
        candidates: [],
        reply: oneAtATimeReply(steps),
      });
      return;
    }
    // A question about this workspace that code can answer gets that answer,
    // the one the bubble showed while it was typed (#8864). Before the keyword
    // rules, whose "questions about your records need AI" is untrue of it.
    const read = await workspaceAnswer(req, parsed.data.message, { aiOn: false, guide: false, sent: true, ...(parsed.data.selection_ids?.length ? { selectionIds: parsed.data.selection_ids } : {}) }).catch(() => null);
    if (read) {
      res.json({
        matched: true,
        intent: "from your workspace",
        key: null,
        score: 99,
        candidates: [],
        reply: read.detail ? `**${read.answer}** · ${read.detail}` : `**${read.answer}**`,
        ...(read.mentions?.length ? { mentions: read.mentions } : {}),
      });
      return;
    }
    const effective = await loadEffectiveRules(db);
    const result = matchBasics(parsed.data.message, toMatchable(effective));
    // The lists an answer names are this workspace's own (their-lists.ts).
    if (result.reply?.includes(LISTS_TOKEN)) result.reply = withTheirLists(result.reply, await listsHere(chatWorkspaceApi(ctxOf(req)), parsed.data.message));
    res.json(result);
    // Remember what we could NOT answer, so the ruleset can grow from what
    // people actually ask. After the response: a question is not worth failing
    // over, and the user is waiting.
    if (!result.matched) void recordMiss(db, parsed.data.message).catch(() => {}); // DETACHED: counting an unanswered question; the answer was already given
  }),
);

// POST /basics — create a custom rule, or override a built-in (builtin_key set).
// AI-REACH: exempt — a basic is what the assistant says to everyone in the
// workspace; one that could write its own would let a single instruction (or text
// planted in a record) set the reply every later person gets. The owner's call.
basicsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = BasicCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const { intent, keywords, reply, enabled, builtin_key } = parsed.data;
    if (builtin_key && !isBuiltinKey(builtin_key)) {
      res.status(400).json({ error: { code: "unknown_builtin", message: `No built-in rule "${builtin_key}"` } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    // Overrides keep the built-in's place; new customs append after everything.
    const position = builtin_key ? builtinDefaultPosition(builtin_key) : nextCustomPosition(await loadEffectiveRules(db));
    try {
      const row = await db
        .insertInto("core_ai_basics")
        .values({
          builtin_key: builtin_key ?? null,
          intent,
          reply,
          keywords: sql`${JSON.stringify(keywords)}::jsonb` as never,
          enabled: enabled ?? true,
          position,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
      void platform().events.emit("core-ai.basic.created", { orgId: ctx.org.id, rowId: row.id });
      res.status(201).json(row);
    } catch (e) {
      // The partial unique index guards against a second override of one
      // built-in. Match on pg's SQLSTATE, with a message fallback in case the
      // driver error is wrapped before it reaches here.
      const code = (e as { code?: string }).code;
      const msg = String((e as Error)?.message ?? "");
      if (code === "23505" || /unique|duplicate key/i.test(msg)) {
        res.status(409).json({ error: { code: "already_overridden", message: `"${builtin_key}" already has an override. Edit it instead` } });
        return;
      }
      throw e;
    }
  }),
);

// PATCH /basics/:id — edit a custom rule or an existing built-in override.
// AI-REACH: exempt — editing what the assistant says to everyone; see POST above
basicsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = BasicUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const d = parsed.data;
    const set: Record<string, unknown> = { updated_at: new Date() };
    if (d.intent !== undefined) set.intent = d.intent;
    if (d.reply !== undefined) set.reply = d.reply;
    if (d.enabled !== undefined) set.enabled = d.enabled;
    if (d.position !== undefined) set.position = d.position;
    if (d.keywords !== undefined) set.keywords = sql`${JSON.stringify(d.keywords)}::jsonb` as never;

    const row = await tenantDb(req)
      .updateTable("core_ai_basics")
      .set(set as never)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "No such rule" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-ai.basic.updated", { orgId: tenantContext(req).org.id, rowId: id });
    res.json(row);
  }),
);

// DELETE /basics/:id — remove a custom rule, or reset a built-in to its default.
// AI-REACH: exempt — removing or resetting what the assistant says to everyone;
// see POST above
basicsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const del = await tenantDb(req).deleteFrom("core_ai_basics").where("id", "=", id).executeTakeFirst();
    if (!del.numDeletedRows) {
      res.status(404).json({ error: { code: "not_found", message: "No such rule" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-ai.basic.deleted", { orgId: tenantContext(req).org.id, rowId: id });
    res.status(204).end();
  }),
);

/** How many unanswered questions a workspace keeps. Enough to see a pattern,
 *  bounded so a chat box someone types into all day cannot grow without end. */
const MISS_CAP = 200;

/** Note one unanswered question, deduped by the matcher's own normalized form
 *  so "How do I add a part?" and "how do i add a part" are one row with a
 *  count of two. */
async function recordMiss(db: ReturnType<typeof tenantDb>, message: string): Promise<void> {
  const normalized = normalize(message);
  if (!normalized) return;
  const sample = message.trim().slice(0, 500);
  await db
    .insertInto("core_ai_basics_misses")
    .values({ normalized, sample } as never)
    .onConflict((c) =>
      c.column("normalized").doUpdateSet({
        times: sql`core_ai_basics_misses.times + 1`,
        last_seen: new Date(),
        sample,
        // Asking again after it was dismissed is the workspace saying it still
        // matters, so it comes back to the list.
        dismissed: false,
      } as never),
    )
    .execute();
  const total = await db
    .selectFrom("core_ai_basics_misses")
    .select(({ fn }) => fn.countAll<number>().as("n"))
    .executeTakeFirst();
  if (Number(total?.n ?? 0) > MISS_CAP) {
    // Drop the least-asked, oldest ones — a question asked once a month ago is
    // the least useful thing in the list.
    await sql`
      delete from core_ai_basics_misses
      where id in (
        select id from core_ai_basics_misses
        order by times asc, last_seen asc
        limit greatest(0, (select count(*) from core_ai_basics_misses) - ${MISS_CAP})
      )
    `.execute(db);
  }
}

// GET /basics/misses — what basic mode could not answer, most asked first.
// This is the whole point of recording them: a list you can turn into rules.
basicsRouter.get(
  "/misses",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const rows = await tenantDb(req)
      .selectFrom("core_ai_basics_misses")
      .select(["id", "sample", "times", "first_seen", "last_seen"])
      .where("dismissed", "=", false)
      .orderBy("times", "desc")
      .orderBy("last_seen", "desc")
      // list-cap-ok: the fifty most asked; a rule is written from the top of this list, and the rest are rarer questions of the same kinds
      .limit(50)
      .execute();
    res.json({ items: rows });
  }),
);

// DELETE /basics/misses/:id — dealt with (a rule was written, or it does not
// deserve one). Kept as a flag rather than a delete so asking again brings it
// back rather than silently starting the count over.
// AI-REACH: exempt — this module IS the assistant, and deciding which questions
// it should learn to answer is the workspace owner's call, not its own
basicsRouter.delete(
  "/misses/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    await tenantDb(req)
      .updateTable("core_ai_basics_misses")
      .set({ dismissed: true } as never)
      .where("id", "=", req.params.id!)
      .execute();
    res.status(204).end();
  }),
);

// GET /basics/learned — the successful interactions that could become commands.
//
// This is what the no-AI ruleset has been missing. Its 26 rules answer with
// TEXT, so a workspace without AI can be TOLD how to add a location and cannot
// be asked to add twelve. But every write Ask Cobb performs is recorded, and
// now so is the sentence that caused it — which makes each one a worked
// example. Group a turn's writes, generalise the literals the sentence and the
// operations share, and you have a command the workspace can run on its own.
//
// Only examples that GENERALISE are returned: deriveCommand refuses anything it
// cannot explain from the message, and an example that explains nothing is not
// a candidate, it is just history.
// AI-REACH: exempt — this module IS the assistant; which of its own commands a
// workspace adopts is the owner's call, not its own
basicsRouter.get(
  "/learned",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const rows = await tenantDb(req)
      .selectFrom("core_ai_chat_writes")
      .select(["id", "turn_id", "prompt", "tool", "entity_kind", "entity_label", "payload", "created_at"])
      .where("prompt", "is not", null)
      .where("undone_at", "is", null)
      .orderBy("created_at", "desc")
      // list-cap-ok: the recent examples a suggestion is drawn from; older turns are history, not candidates
      .limit(400)
      .execute();

    // One sentence, all of its writes: twelve racks are ONE example. The rule
    // is in group-writes.ts — it used to key on the wall-clock MINUTE, which
    // split any request unlucky enough to straddle :59.
    const groups = groupWritesByRequest(rows);

    const items: Array<{
      prompt: string;
      did: string;
      operations: number;
      template: string;
      pattern: string;
      slots: Array<{ name: string; kind: string }>;
      plan: Operation[];
      repeat_field?: string;
      repeat_shape?: string;
      last_used: string;
    }> = [];
    for (const group of groups) {
      const first = group[0]!;
      const ops: Operation[] = group.map((r) => ({
        tool: r.tool,
        entity_kind: r.entity_kind,
        payload: ((r.payload as { args?: Record<string, unknown> } | null)?.args ??
          (r.payload as Record<string, unknown> | null) ??
          {}) as Record<string, unknown>,
        ...(r.tool === "action"
          ? { action_id: String((r.payload as { action_id?: string } | null)?.action_id ?? r.entity_label) }
          : {}),
      }));
      const cmd = deriveCommand(String(first.prompt ?? ""), ops);
      if (!cmd) continue; // history, not a command
      items.push({
        prompt: String(first.prompt ?? ""),
        did: `${ops.length} × ${first.tool} ${first.entity_kind || String(ops[0]?.action_id ?? "")}`.trim(),
        operations: ops.length,
        template: cmd.template,
        pattern: cmd.pattern,
        slots: cmd.slots,
        plan: cmd.plan,
        ...(cmd.repeatField ? { repeat_field: cmd.repeatField } : {}),
        ...(cmd.repeatShape ? { repeat_shape: cmd.repeatShape } : {}),
        last_used: new Date(first.created_at).toISOString(),
      });
    }
    // Same template twice is the same command; the most recent wording wins.
    const seen = new Set<string>();
    const unique = items.filter((i) => (seen.has(i.template) ? false : (seen.add(i.template), true)));
    res.json({ items: unique.slice(0, 50) });
  }),
);

// ── Adopted commands: things this workspace can do with no AI at all ────────
//
// A candidate from /basics/learned is a suggestion. Adopting one makes it a
// command: a pattern that binds a sentence and produces writes. The PATTERN is
// the contract, so the server re-binds on every run from what it stored, and
// never runs operations a client sent it — otherwise "run this command" would
// be "write whatever I say" with extra steps.

const CommandCreate = z.object({
  template: z.string().trim().min(3).max(300),
  pattern: z.string().trim().min(3).max(1000),
  slots: z.array(z.object({ name: z.string().min(1).max(60), kind: z.enum(["text", "number", "range"]) })).max(10),
  plan: z.array(z.object({
    tool: z.enum(["create", "update", "delete", "action"]),
    entity_kind: z.string().max(120),
    action_id: z.string().max(120).nullish(),
    payload: z.record(z.unknown()),
  })).min(1).max(5),
  repeat_field: optionalText(60),
  repeat_shape: optionalText(120),
});

function asLearned(row: {
  template: string;
  pattern: string;
  slots: unknown;
  plan: unknown;
  repeat_field: string | null;
  repeat_shape: string | null;
}): LearnedCommand {
  return {
    template: row.template,
    pattern: row.pattern,
    slots: (row.slots as LearnedCommand["slots"]) ?? [],
    plan: (row.plan as Operation[]) ?? [],
    ...(row.repeat_field ? { repeatField: row.repeat_field } : {}),
    ...(row.repeat_shape ? { repeatShape: row.repeat_shape } : {}),
  };
}

/** "Creates 4 locations" — what a person is agreeing to, in words.
 *
 *  Not the kind id. "3 × create core-locations:location" is the shape of the
 *  data, and a confirm button is the last place to make somebody read one. */
function describeOps(ops: Operation[]): string {
  const first = ops[0]!;
  const n = ops.length;
  if (first.tool === "action") {
    const label = String(first.action_id ?? "").split(":")[1]?.replace(/-/g, " ") || "an action";
    return n === 1 ? `Runs ${label}` : `Runs ${label}, ${n} times`;
  }
  const noun = (first.entity_kind.split(":")[1] ?? first.entity_kind).replace(/-/g, " ");
  const verb = first.tool === "create" ? "Creates" : first.tool === "update" ? "Updates" : "Deletes";
  return `${verb} ${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The enabled commands, newest first. Shared by the list route and matching. */
async function loadCommands(db: ReturnType<typeof tenantDb>) {
  return db
    .selectFrom("core_ai_commands")
    .select(["id", "template", "pattern", "slots", "plan", "repeat_field", "repeat_shape", "enabled", "times_used", "last_used_at", "created_at"])
    .orderBy("created_at", "desc")
    .execute();
}

interface ShippedCommandRow {
  id: string;
  module_name: string;
  template: string;
  description: string | null;
  pattern: string;
  slots: unknown;
  plan: unknown;
  repeat_field: string | null;
  repeat_shape: string | null;
}

/** Commands the workspace's ENABLED modules ship, and the platform's own.
 *
 *  Teaching a command by watching an AI only helps somebody who had an AI. A
 *  brand-new workspace with none at all should already be able to be asked for
 *  the handful of things everyone wants, so modules declare those in their
 *  manifests and registry-sync compiles them into entity_commands at boot.
 *
 *  Filtered by what this workspace has ENABLED, or a workspace would be offered
 *  a command that writes to tables it does not have. The platform's commands
 *  (api/src/platform/platform-commands.ts) run the kernel's own actions on the
 *  workspace's own fields, so every workspace has them. */
async function loadShippedCommands(orgId: string): Promise<ShippedCommandRow[]> {
  const meta = platform().db.meta as {
    selectFrom: (t: string) => {
      innerJoin: (t: string, a: string, b: string) => {
        select: (cols: string[]) => {
          where: (c: string, op: string, v: unknown) => {
            execute: () => Promise<ShippedCommandRow[]>;
          };
        };
      };
      select: (cols: string[]) => {
        where: (c: string, op: string, v: unknown) => {
          execute: () => Promise<ShippedCommandRow[]>;
        };
      };
    };
  };
  const columns = [
    "entity_commands.id as id",
    "entity_commands.module_name as module_name",
    "entity_commands.template as template",
    "entity_commands.description as description",
    "entity_commands.pattern as pattern",
    "entity_commands.slots as slots",
    "entity_commands.plan as plan",
    "entity_commands.repeat_field as repeat_field",
    "entity_commands.repeat_shape as repeat_shape",
  ];
  try {
    const ofModules = await meta
      .selectFrom("entity_commands")
      .innerJoin("org_modules", "org_modules.module_name", "entity_commands.module_name")
      .select(columns)
      // A row in org_modules IS enablement; there is no `enabled` column, and
      // asking for one threw, which the catch below turned into "this
      // workspace has no shipped commands". Silent-empty-on-error is how a
      // broken query looks exactly like an empty world.
      .where("org_modules.org_id", "=", orgId)
      .execute();
    const ofPlatform = await meta.selectFrom("entity_commands").select(columns).where("entity_commands.module_name", "=", PLATFORM_OWNER).execute();
    return [...ofModules, ...ofPlatform];
  } catch (e) {
    // An instance whose platform migration has not run yet genuinely has none.
    // Anything else is a bug, and must not read as an empty world.
    const msg = (e as Error).message ?? "";
    if (!/entity_commands/.test(msg)) console.warn(`[core-ai] shipped commands unreadable: ${msg}`);
    return [];
  }
}

/** The computed commands the modules this workspace has turned on bring. A
 *  read that failed brings none, and says so: the person still gets the rest. */
async function moduleCommandsHere(orgId: string): Promise<ModuleComputedCommand[]> {
  return platform().actions.commandsHere(orgId).catch((err: unknown) => {
    console.warn(`[core-ai] the modules' commands could not be read: ${(err as Error).message}`);
    return [];
  });
}

/** Does any adopted command claim this message? First match wins, newest
 *  first, which is the same "most recently taught wins" a person expects. */
export async function matchCommand(
  db: ReturnType<typeof tenantDb>,
  message: string,
  orgId?: string,
  /** Where to look, when the user pointed at something. */
  ctx?: { wsApi: WorkspaceApi; selectionIds?: string[]; pageKind?: string },
): Promise<CodePlan | null> {
  // A COMPUTED command is checked first: it is the most specific thing that
  // can match, and unlike the others it has to go and look at the workspace
  // before it can say what it would do.
  if (ctx?.wsApi) {
    const claims = commandsFor(message, orgId ? await moduleCommandsHere(orgId) : []);
    const offer = claims.length ? await offerOf(claims, { ...ctx, message }) : null;
    if (offer) return ctx.pageKind ? { ...offer, page_kind: ctx.pageKind } : offer;
  }
  // The workspace's OWN commands first: something it taught itself beats
  // something we guessed everyone would want, and it is the more specific of
  // the two by definition.
  for (const row of await loadCommands(db)) {
    if (!row.enabled) continue;
    const ops = bindCommand(asLearned(row), message);
    if (ops?.length) return { id: row.id, template: row.template, operations: ops, ...summaryOf(asLearned(row), ops, message) };
  }
  if (!orgId) return null;
  for (const row of await loadShippedCommands(orgId)) {
    // A workspace can turn a shipped command off by adopting it and disabling
    // that copy; a disabled row with the same template wins here.
    const ops = bindCommand(asLearned(row), message);
    if (ops?.length) return { id: `shipped:${row.id}`, template: row.template, operations: ops, ...summaryOf(asLearned(row), ops, message, row.description) };
  }
  return null;
}

/** A bound command says what it will do in the person's own words ("Add
 *  Aran to the yarn weight choices", "Add a place called Blue bin in Shelf").
 *  A run of several is described by its count ("Creates 4 locations"), which
 *  is what a person checks before confirming it. */
function summaryOf(cmd: LearnedCommand, ops: Operation[], message: string, description?: string | null): { summary?: string } {
  const blanks = !!description && /\{[a-z0-9_]+\}/i.test(description);
  const said = blanks || ops.length === 1 ? sayCommand(cmd, message, description) : null;
  return said ? { summary: said } : {};
}

// POST /basics/commands/match — "does anything I know fit what is being typed?"
//
// Asked WHILE the user types, before they press enter, so the offer appears
// beside a sentence they have not sent yet. That is what lets a learned command
// and a real AI live together without either one hijacking the other: the AI
// path is untouched (enter still sends), and the free path is taken only by
// choosing it. Nothing is written, nothing is recorded, and an unmatched
// message is NOT a basics miss — a half-typed sentence has not failed at
// anything.
// AI-REACH: exempt — a POST that writes nothing; it answers "would this match",
// which the assistant has no use for since it can invoke the action directly
basicsRouter.post(
  "/commands/match",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const body = z
      .object({
        message: z.string().min(1).max(BASICS_MESSAGE_MAX),
        // What the user is pointing at, so "delete duplicates" can mean the
        // ones in THIS rack rather than every one in the workspace.
        selection_ids: z.array(z.string().max(64)).max(200).optional(),
        // The list on screen, so "from this page" means this page.
        page_kind: z.string().max(120).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return badBody(res, body.error);
    const hit = await matchCommand(tenantDb(req), body.data.message, tenantContext(req).org.id, {
      wsApi: chatWorkspaceApi(ctxOf(req)),
      ...(body.data.selection_ids?.length ? { selectionIds: body.data.selection_ids } : {}),
      ...(body.data.page_kind ? { pageKind: body.data.page_kind } : {}),
    });
    res.json({
      command: hit
        ? {
            id: hit.id,
            template: hit.template,
            operations: hit.operations.length,
            // A computed command says what it FOUND ("delete 2 duplicate
            // places, keeping the original of each"); a bound one is described
            // from its operations as before.
            summary: hit.summary ?? describeOps(hit.operations),
            // Everything it will touch, one per line: the card lists them.
            ...(hit.lines?.length ? { lines: hit.lines } : {}),
            // What it found and is leaving alone: the sentence, every record
            // as its own bullet, and what Enter would do about them.
            ...(hit.note ? { note: hit.note } : {}),
            ...(hit.leftHeading ? { leftHeading: hit.leftHeading } : {}),
            ...(hit.also?.length ? { also: hit.also } : {}),
            ...(hit.hint ? { hint: hit.hint } : {}),
            ...(hit.sections?.length ? { sections: hit.sections } : {}),
            ...(hit.pick_one ? { pick_one: true } : {}),
            // Sent back with the run, which plans the sentence again.
            ...(hit.page_kind ? { page_kind: hit.page_kind } : {}),
          }
        : null,
    });
  }),
);

// GET /basics/commands — what this workspace has taught itself to do.
basicsRouter.get(
  "/commands",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const own = await loadCommands(tenantDb(req));
    const shipped = await loadShippedCommands(tenantContext(req).org.id);
    // Shipped ones the workspace has ALSO taught itself are the same command;
    // its own copy wins, and showing both would read as a duplicate.
    const taught = new Set(own.map((c) => c.template));
    res.json({
      items: [
        ...own.map((c) => ({ ...c, shipped: false, module_name: null as string | null, description: null as string | null })),
        ...shipped
          .filter((c) => !taught.has(c.template))
          .map((c) => ({
            id: `shipped:${c.id}`,
            template: c.template,
            pattern: c.pattern,
            slots: c.slots,
            plan: c.plan,
            repeat_field: c.repeat_field,
            repeat_shape: c.repeat_shape,
            enabled: true,
            times_used: 0,
            last_used_at: null,
            created_at: null,
            shipped: true,
            module_name: c.module_name,
            description: c.description,
          })),
      ],
    });
  }),
);

// POST /basics/commands — adopt a candidate.
// AI-REACH: exempt — teaching the workspace a new way to write to itself is the
// owner's call, and an assistant that could adopt its own commands could widen
// its own reach
basicsRouter.post(
  "/commands",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = CommandCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const d = parsed.data;
    // The pattern must compile HERE, not at run time in front of a user.
    try {
      new RegExp(d.pattern, "i");
    } catch {
      res.status(400).json({ error: { code: "bad_pattern", message: "That command's pattern is not a valid expression." } });
      return;
    }
    const row = await tenantDb(req)
      .insertInto("core_ai_commands")
      .values({
        template: d.template,
        pattern: d.pattern,
        slots: sql`${JSON.stringify(d.slots)}::jsonb`,
        plan: sql`${JSON.stringify(d.plan)}::jsonb`,
        repeat_field: d.repeat_field ?? null,
        repeat_shape: d.repeat_shape ?? null,
      } as never)
      .onConflict((c) => c.column("template").doUpdateSet({
        pattern: d.pattern,
        slots: sql`${JSON.stringify(d.slots)}::jsonb`,
        plan: sql`${JSON.stringify(d.plan)}::jsonb`,
        repeat_field: d.repeat_field ?? null,
        repeat_shape: d.repeat_shape ?? null,
        enabled: true,
      } as never))
      .returningAll()
      .executeTakeFirstOrThrow();
    res.status(201).json(row);
  }),
);

// PATCH /basics/commands/:id — turn one off without forgetting it.
// AI-REACH: exempt — switching the workspace's own write commands is the owner's
// call; an assistant that could switch them could widen its own reach (see POST above)
basicsRouter.patch(
  "/commands/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const enabled = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!enabled.success) return badBody(res, enabled.error);
    await tenantDb(req)
      .updateTable("core_ai_commands")
      .set({ enabled: enabled.data.enabled } as never)
      .where("id", "=", req.params.id!)
      .execute();
    res.status(204).end();
  }),
);

// DELETE /basics/commands/:id — forget it.
// AI-REACH: exempt — forgetting one of the workspace's write commands is the
// owner's call about the assistant's reach (see POST above)
basicsRouter.delete(
  "/commands/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    await tenantDb(req).deleteFrom("core_ai_commands").where("id", "=", req.params.id!).execute();
    res.status(204).end();
  }),
);

// GET /basics/commands/:id/export — the manifest snippet for a command.
//
// The way one workspace's command becomes everyone's. A command that turns out
// to be common should ship in the module, not be re-taught by every workspace
// that wants it — but the sentence somebody typed is THEIR data, so this hands
// it back as text for a person to read, edit and contribute, rather than
// uploading anything anywhere. What comes out is the manifest form, so
// contributing it is a paste into the module and a PR.
// AI-REACH: exempt — reads one command and formats it; nothing to invoke
basicsRouter.get(
  "/commands/:id/export",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const row = await tenantDb(req)
      .selectFrom("core_ai_commands")
      .select(["id", "template", "plan", "repeat_field", "repeat_shape"])
      .where("id", "=", req.params.id!)
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "No such command." } });
      return;
    }
    const plan = (row.plan as Operation[]) ?? [];
    const moduleName = String(plan[0]?.entity_kind ?? "").split(":")[0] || "your-module";
    // ascii-only: a manifest command id, which is an ASCII identifier
    const slug = row.template.replace(/\{[a-z0-9_]+\}/gi, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "command";
    // The manifest shape, not the stored shape: no pattern (it is compiled from
    // the template) and camelCase keys, so it can be pasted straight in.
    const snippet = {
      id: `${moduleName}:${slug}`,
      template: row.template,
      description: "",
      plan: plan.map((op) => ({
        tool: op.tool,
        entityKind: op.entity_kind,
        ...(op.action_id ? { actionId: op.action_id } : {}),
        payload: op.payload,
      })),
      ...(row.repeat_field ? { repeatField: row.repeat_field } : {}),
      ...(row.repeat_shape ? { repeatShape: row.repeat_shape } : {}),
    };
    res.json({
      module: moduleName,
      where: `modules/${moduleName}/src/module.ts → exposes.commands`,
      snippet: JSON.stringify(snippet, null, 2),
    });
  }),
);

// POST /basics/commands/:id/run — do it.
//
// The message is re-bound against the STORED pattern here; the client sends
// what the user typed, never the operations. Each write goes through
// performWrite, so a command a workspace taught itself is ledgered and undoable
// exactly like one an AI performed.
const runConfirmedCommand = asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    if (!(await requireAPerson(req, res))) return;
    const body = z
      .object({
        message: z.string().min(1).max(BASICS_MESSAGE_MAX),
        run_id: z.string().uuid().optional(),
        selection_ids: z.array(z.string().max(64)).max(200).optional(),
        /** One section of a computed plan (its key), when the card offered
         *  the destinations one at a time. Absent: the whole plan. */
        section: z.string().min(1).max(120).optional(),
        /** The page the offer was made for (its `page_kind`). Without it
         *  "from this page" is planned again over every list. */
        page_kind: z.string().max(120).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return badBody(res, body.error);
    const db = tenantDb(req);
    const userId = sessionUserId(req)!;
    const runId = body.data.run_id ?? randomUUID();
    const { run_id: _runId, ...input } = body.data;
    const claimed = await db.insertInto("core_ai_command_runs").values({
      id: runId, user_id: userId, command_id: req.params.id!, request: JSON.stringify(input),
    }).onConflict((oc) => oc.column("id").doNothing()).returning("id").executeTakeFirst();
    if (!claimed) {
      const run = await db.selectFrom("core_ai_command_runs").selectAll().where("id", "=", runId).where("user_id", "=", userId).executeTakeFirst();
      if (!run || run.command_id !== req.params.id || !isDeepStrictEqual(run.request, input)) {
        res.status(409).json({ error: { code: "run_conflict", message: "That run belongs to a different instruction." } });
        return;
      }
      if (run.status === "done") res.status(run.status_code).json(run.result);
      else res.status(202).json({ run_id: runId, status: "running" });
      return;
    }
    let outcome: { status: number; body: Record<string, unknown> };
    try {
      outcome = await executeCommand(req, input, runId);
    } catch (error) {
      console.error("[core-ai] command run interrupted", runId, error);
      const writes = await db.selectFrom("core_ai_chat_writes").select(["id", "tool"]).where("turn_id", "=", runId).where("user_id", "=", userId).execute();
      outcome = { status: 200, body: {
        ok: false, done: writes.length, failed: 1,
        message: "The command stopped before I could confirm its full outcome. Check the records before asking again.",
        ledger_ids: writes.map((w) => w.id), undoable: writes.every((w) => w.tool !== "action"),
      } };
    }
    const result = { ...outcome.body, run_id: runId };
    await db.updateTable("core_ai_command_runs").set({
      result: JSON.stringify(result), status_code: outcome.status, status: "done", finished_at: new Date(),
    } as never).where("id", "=", runId).execute();
    res.status(outcome.status).json(result);
});

// AI-REACH: exempt internal: a person confirms their command; the assistant cannot confirm its own writes
// UI-REACH: compatibility for older clients; the current panel uses /commands/:id/runs
basicsRouter.post("/commands/:id/run", runConfirmedCommand);
// AI-REACH: exempt internal: a person confirms their command; the assistant cannot confirm its own writes
basicsRouter.post("/commands/:id/runs", runConfirmedCommand);

// AI-REACH: exempt internal: a person recovers their own confirmed command and its Undo handles
basicsRouter.get("/command-runs", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  if (!(await requireAPerson(req, res))) return;
  const items = await tenantDb(req).selectFrom("core_ai_command_runs").selectAll()
    .where("user_id", "=", sessionUserId(req)!).where("delivered_at", "is", null).orderBy("created_at").execute();
  res.json({ items });
}));

// AI-REACH: exempt internal: a person reads the outcome of their own confirmed command
basicsRouter.get("/command-runs/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  if (!(await requireAPerson(req, res))) return;
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return badBody(res, id.error);
  const run = await tenantDb(req).selectFrom("core_ai_command_runs").selectAll()
    .where("id", "=", id.data).where("user_id", "=", sessionUserId(req)!).executeTakeFirst();
  if (!run) { res.status(404).json({ error: { code: "not_found", message: "That command run is not available." } }); return; }
  res.json({ run });
}));

async function executeCommand(req: Request, body: { message: string; selection_ids?: string[]; section?: string; page_kind?: string }, runId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const db = tenantDb(req);
    const wanted = req.params.id!;
    // A shipped command has no row in the tenant: it belongs to a module, and
    // the workspace never adopted it. Resolve it from the registry instead,
    // still checking the module is enabled HERE, so an id from another
    // workspace's module cannot be replayed into this one.
    let row: {
      id: string;
      template: string;
      pattern: string;
      slots: unknown;
      plan: unknown;
      repeat_field: string | null;
      repeat_shape: string | null;
      enabled: boolean;
    } | undefined;
    // Re-computed, not replayed. Between the offer and the confirm somebody may
    // have deleted one of these themselves, and running a stale list would
    // delete whatever now sits at those ids.
    if (wanted.startsWith("computed:")) {
      const id = commandIdOf(wanted.slice("computed:".length));
      const brought = await moduleCommandsHere(tenantContext(req).org.id);
      const choosing = id === CHOICE;
      if (choosing && !body.section) {
        return { status: 409, body: { error: { code: "choose_one", message: saidWithChanges("That could mean more than one thing. Choose one on the card.", 0, { failed: true }) } } };
      }
      // A choice runs the command that was picked, if the sentence still asks
      // for it: its module may have been turned off since.
      const computed = choosing
        ? commandsFor(body.message, brought).find((c) => c.id === body.section)
        : [...COMPUTED_COMMANDS, ...brought.map(fromModule)].find((c) => c.id === id);
      if (!computed) {
        return { status: 404, body: { error: { code: "unknown_command", message: "No such command." } } };
      }
      const wsApiC = chatWorkspaceApi(ctxOf(req));
      const asked = {
        wsApi: wsApiC,
        // The same sentence the offer was made for, so the re-computation is
        // of the SAME request rather than of the command in the abstract.
        message: body.message,
        ...(body.selection_ids?.length ? { selectionIds: body.selection_ids } : {}),
        ...(body.page_kind ? { pageKind: body.page_kind } : {}),
      };
      const plan = await computed.plan(asked);
      if (!plan?.operations.length) {
        // "There are none now" is only said of lists that were read to the end.
        const said = await computed.instead(asked).catch(() => null);
        if (said) return { status: 200, body: { ok: true, done: 0, failed: 0, message: saidWithChanges(`${said.answer}${said.detail ? `: ${said.detail}` : ""}`, 0, { failed: true }) } };
        return { status: 200, body: { ok: true, done: 0, failed: 0, message: computed.id === "duplicates" ? "Nothing to do: there are no duplicates now." : "Nothing to do: what this would change is not there now." } };
      }
      // One destination of several: only its operations, re-computed like the
      // rest, so a section that is no longer there (the page changed, or it
      // already ran) is refused by name rather than run as something else.
      let operations = plan.operations;
      if (body.section && !choosing) {
        const section = plan.sections?.find((s) => s.key === body.section);
        if (!section) {
          return { status: 409, body: {
            // Refused before any of it ran: none of it changed anything.
            error: { code: "section_gone", message: saidWithChanges("That part of the plan is not there any more: the page has changed since it was offered.", 0, { failed: true }) },
          } };
        }
        operations = section.operations;
      }
      const uid = sessionUserId(req) ?? "";
      const outs = await performWrites(wsApiC, db, uid, operations.map(writeOf), {
        auto: false,
        orgId: tenantContext(req).org.id,
        prompt: body.message,
        turnId: runId,
      });
      return { status: 200, body: {
        ...(body.section ? { section: body.section } : {}),
        ok: outs.ok,
        done: outs.count,
        failed: outs.failed.length,
        message: outs.message,
        ledger_ids: outs.ledger_ids,
        // Whether the ledger can put this back. The panel offered Undo on
        // every run that left ledger rows, and pressing it on a move (which
        // the ledger records but cannot reverse) went nowhere (2026-09-11).
        undoable: outs.undoable,
        ...(outs.destination ? { destination: outs.destination } : {}),
        // The records it changed, named, so the result's sentence opens them.
        ...(outs.touched?.length ? { touched: outs.touched } : {}),
      } };
    }
    if (wanted.startsWith("shipped:")) {
      const id = wanted.slice("shipped:".length);
      const found = (await loadShippedCommands(tenantContext(req).org.id)).find((c) => c.id === id);
      row = found ? { ...found, enabled: true } : undefined;
    } else {
      row = await db
        .selectFrom("core_ai_commands")
        .select(["id", "template", "pattern", "slots", "plan", "repeat_field", "repeat_shape", "enabled"])
        .where("id", "=", wanted)
        .executeTakeFirst();
    }
    if (!row || !row.enabled) {
      return { status: 404, body: { error: { code: "not_found", message: "No such command." } } };
    }
    const ops = bindCommand(asLearned(row), body.message);
    if (!ops?.length) {
      return { status: 400, body: {
        error: { code: "no_match", message: `That does not fit "${row.template}", so I have not done anything.` },
      } };
    }
    const wsApi = chatWorkspaceApi(ctxOf(req));
    const userId = sessionUserId(req) ?? "";
    // The same sentence the computed path gives, from the same function, so
    // a taught command that runs an action also says what the action said.
    const reqs = ops.map(writeOf);
    const outcomes: WriteOutcome[] = [];
    for (const r of reqs) {
      outcomes.push(await performWrite(wsApi, db, userId, r, { auto: false, prompt: body.message, turnId: runId, orgId: tenantContext(req).org.id }));
    }
    const done = outcomes.filter((o) => o.ok);
    const failed = outcomes.filter((o) => !o.ok);
    const result = {
      ok: failed.length === 0,
      done: done.length,
      failed: failed.length,
      message: bulkMessage(reqs, outcomes),
      ledger_ids: done.map((d) => d.ledger_id).filter((id): id is string => !!id),
      undoable: done.every((d) => d.undoable !== false),
      ...(done.find((d) => d.destination)?.destination ? { destination: done.find((d) => d.destination)!.destination } : {}),
      ...(touchedBy(done).length ? { touched: touchedBy(done) } : {}),
    };
    if (done.length && !wanted.startsWith("shipped:")) {
      await db
        .updateTable("core_ai_commands")
        .set({ times_used: sql`times_used + ${done.length}`, last_used_at: new Date() } as never)
        .where("id", "=", row.id)
        .execute()
        .catch(() => {});
    }
    return { status: 200, body: result };
}

/** Fields the tool result will carry per kind: native declared fields plus
 *  this workspace's custom ones. exposableFields is applied by the route the
 *  tool reads, so a hidden field simply never has a value to group by. */
function kindFieldsOf(
  rows: Array<{ id: string; fields?: Array<{ name: string }>; custom_fields?: Array<{ name: string }> }>,
  words: KindWords[],
): KindFields[] {
  return words.map((w) => {
    const row = rows.find((r) => r.id === w.id);
    const fields = [...(row?.fields ?? []), ...(row?.custom_fields ?? [])].map((f) => f.name);
    return { ...w, fields };
  });
}

const COUNT_EXACT_MAX = 2000;

/** Every record of one kind, counted exactly, or null when it could not be.
 *  An incomplete count is null too: a number that is quietly a page size is
 *  the wrong answer this exists to not give. */
async function countRecords(wsApi: WorkspaceApi, kind: string): Promise<{ total: number; units?: number } | null> {
  const tool = getTool("count_records");
  if (!tool) return null;
  const r = (await tool.execute(wsApi, { kind })) as { ok: boolean; data?: { total?: unknown; units?: unknown; complete?: unknown } };
  if (!r.ok || !r.data || r.data.complete !== true || typeof r.data.total !== "number") return null;
  return { total: r.data.total, ...(typeof r.data.units === "number" ? { units: r.data.units } : {}) };
}

async function countAnswer(
  message: string,
  wsApi: WorkspaceApi,
  kindRows: Array<{ id: string; fields?: Array<{ name: string }>; custom_fields?: Array<{ name: string }> }>,
  words: KindWords[],
): Promise<{ answer: string; detail: string } | null> {
  const kinds = kindFieldsOf(kindRows, words);
  const q = countQuestionOf(message, kinds);
  if (!q) return null;
  const tool = getTool("count_records");
  if (!tool) return null;
  const run = async (kind: string, args: Record<string, unknown>): Promise<CountResult | null> => {
    const r = (await tool.execute(wsApi, { kind, ...args })) as { ok: boolean; data?: CountResult & { scanned?: number } };
    if (!r.ok || !r.data) return null;
    if ((r.data.scanned ?? 0) > COUNT_EXACT_MAX) return null;
    return r.data;
  };
  if (q.kind === "most-of") {
    // Several kinds can declare the field; the one with records is the one
    // meant. Two with records is a genuine ambiguity, so no answer.
    // A kind counts as an owner only if some record actually carries a value:
    // parts declare a manufacturer too, and four parts with it blank must not
    // make "which manufacturer do I have the most of" ambiguous.
    const answers: Array<{ kind: KindFields; r: CountResult }> = [];
    for (const id of q.entityKinds) {
      const kind = kinds.find((k) => k.id === id);
      if (!kind) continue;
      const r = await run(id, { group_by: q.field });
      if (r && r.total > 0 && (r.groups ?? []).some((g) => g.value !== "(blank)")) answers.push({ kind, r });
    }
    return answers.length === 1 ? phraseMostOf(q, answers[0]!.kind, answers[0]!.r) : null;
  }
  // count-text: one named kind, or every kind that has records.
  const targets = q.entityKind ? kinds.filter((k) => k.id === q.entityKind) : kinds;
  const hits: Array<{ kind: KindFields; r: CountResult }> = [];
  for (const kind of targets) {
    const r = await run(kind.id, { q: q.needle });
    if (!r) {
      if (q.entityKind) return null;
      continue;
    }
    if (r.total > 0 || q.entityKind) hits.push({ kind, r });
  }
  if (q.entityKind) return hits[0] ? phraseCountText(q, hits[0].kind, hits[0].r) : null;
  // Nothing mentions the whole phrase: "delta printers" named the thing as
  // well as the value, and the record carries only "delta" (#6562). A shorter
  // needle answers only when exactly one kind mentions it, so a word that is
  // common across kinds stays the model's to ask about.
  if (hits.length === 0 && q.narrower?.length) {
    for (const needle of q.narrower) {
      const found: Array<{ kind: KindFields; r: CountResult }> = [];
      for (const kind of kinds) {
        const r = await run(kind.id, { q: needle });
        if (r && r.total > 0) found.push({ kind, r });
      }
      if (found.length === 1) return phraseCountText({ ...q, needle }, found[0]!.kind, found[0]!.r);
      if (found.length > 1) return null;
    }
  }
  // Nothing anywhere mentions the word and no kind was named: that is an
  // unknown noun ("how many sheep"), and an unprompted "none" is a guess. Stay
  // quiet, as live-answers always has; naming the kind gets a real zero.
  if (hits.length === 0) return null;
  if (hits.length === 1) return phraseCountText(q, hits[0]!.kind, hits[0]!.r);
  const total = hits.reduce((n, h) => n + h.r.total, 0);
  return {
    answer: `${countOf(total, "thing")} mention "${q.needle}"`,
    detail: hits.map((h) => `${h.r.total} ${h.r.total === 1 ? h.kind.singular : h.kind.plural}`).join(", "),
  };
}

/** A question about this workspace answered from it, with no model: the
 *  bubble under the box while it is typed, and the reply once it is sent. One
 *  function for both, so the reply can never say "that needs AI" about a
 *  question the bubble just answered (#8864). */
export interface WorkspaceAnswer {
  answer: string;
  detail?: string;
  mentions?: Array<{ kind: string; id: string; label: string }>;
  from: "workspace" | "guide";
}

async function workspaceAnswer(req: Request, message: string, opts: { aiOn: boolean; guide: boolean; sent?: boolean; selectionIds?: string[] }): Promise<WorkspaceAnswer | null> {
  const db = tenantDb(req);
  const wsApi = chatWorkspaceApi(ctxOf(req));
  // A sentence whose command could offer nothing ("add 10 zip ties", and two
  // parts fit): what the module says instead, rather than "use + New" (#8868).
  // Only once sent: while it is typed, "add 10 zi" names no part yet.
  if (opts.sent) {
    const said = await insteadSaid({ wsApi, message, ...(opts.selectionIds?.length ? { selectionIds: opts.selectionIds } : {}) }, await moduleCommandsHere(tenantContext(req).org.id));
    if (said) return { ...said, from: "workspace" };
  }
  const kindsRes = await wsApi.request("GET", KINDS_AS_THEIR_READER);
  const kindRows =
    (kindsRes.body.items as Array<{ id: string; display_name?: string; display_name_plural?: string }> | undefined) ??
    [];
  const kinds: KindWords[] = kindRows.map((k) => {
    const singular = (k.display_name ?? k.id.split(":")[1] ?? k.id).toLowerCase();
    return { id: k.id, singular, plural: (k.display_name_plural ?? pluralise(singular)).toLowerCase() };
  });

  const q = readQuestionOf(message, kinds);
  if (!q) {
    // A count of a VALUE inside a kind ("how many bambus", "any deltas",
    // "which model do I have the most of") - the questions a model got wrong
    // by reading a partial page. Counted by the same tool the model would
    // call, so there is one implementation and this one never samples.
    const counted = await countAnswer(message, wsApi, kindRows, kinds).catch(() => null);
    if (counted) return { ...counted, from: "workspace" };
    // Not a question about their records — but it may be one Cobb can answer
    // from the guide ("what can you do?", "where do I scan?"). Those answers
    // are lexical and already written down, so showing one before the message
    // is sent costs nothing and saves a whole model call. Once sent, the
    // keyword rules answer it themselves.
    if (!opts.guide) return null;
    const guide = await guideAnswerFor(db, message, opts.aiOn, addableLists(kindRows as ListKind[], message)).catch(() => null);
    return guide ? { answer: guide, from: "guide" } : null;
  }

  try {
    if (q.kind === "count") {
      const label = kinds.find((k) => k.id === q.entityKind);
      // Counted by the tool the model and the MCP server count with: the
      // kind's own total, asked once. Counting the rows of one list page
      // said "200 parts" for a workspace of 3,006, because the page stops
      // at 200 whatever limit is asked for (#7816).
      const counted = await countRecords(wsApi, q.entityKind);
      if (!counted) return null;
      const n = counted.total;
      // A record can stand for several identical things (one entry for five
      // printers). "How many printers" is the things; the entries go beside.
      if (counted.units !== undefined && counted.units !== n) {
        const thingNoun = counted.units === 1 ? label?.singular : label?.plural;
        if (thingNoun) return { answer: `${counted.units} ${thingNoun}`, detail: `in ${n} ${n === 1 ? "entry" : "entries"}`, from: "workspace" };
      }
      // No word for the thing, no answer. readQuestionOf only matches a noun
      // it found in this workspace's own kinds, so this cannot normally
      // happen — and inventing a generic noun to fill the gap would put a
      // number next to a word the user never used.
      const noun = n === 1 ? label?.singular : label?.plural;
      if (!noun) return null;
      return { answer: `${n} ${noun}`, detail: "in this workspace", from: "workspace" };
    }
    if (q.kind === "attention") {
      const r = await wsApi.request("GET", "/attention");
      return { ...attentionSaid(r.body as AttentionBody), from: "workspace" };
    }
    if (q.kind === "due") {
      // The calendar every module feeds: maintenance, tasks, expiry dates and
      // every deadline-shaped date field, the same events the dashboard's Up
      // next reads (#8867).
      const today = dayHere();
      const r = await wsApi.request("GET", `/calendar/events?from=${today}&to=${addDays(today, q.days)}`);
      const items = (r.body as { items?: DueEvent[] }).items;
      if (!Array.isArray(items)) return null;
      return { ...dueSaid(items, q, today), from: "workspace" };
    }
    if (q.kind === "where") {
      const r = await wsApi.request(
        "GET",
        `/modules/core-search/search?q=${encodeURIComponent(q.name)}`,
      );
      const hits = ((r.body as { items?: SearchHit[] }).items ?? []).slice(0, 3);
      if (hits.length === 0) return null;
      // One hit answers; several is a list, not an answer, so it says how
      // many rather than picking one. Either way the names it shows are the
      // records it found, so the bubble can open them (mentions, as a chat
      // reply carries them).
      const found = hits.flatMap((h) => (h.kind && h.id && h.title ? [{ kind: h.kind, id: h.id, label: h.title }] : []));
      const answer = whereSaid(q.name, hits);
      const named = namedRecords(`${answer.answer}\n${answer.detail}`, found).named;
      return { ...answer, ...(named.length ? { mentions: named } : {}), from: "workspace" };
    }
    // low-stock: the module owns the definition of "low", so ask it — and a
    // workspace without inventory has no answer here rather than a zero,
    // which would read as "nothing is low" when nothing is even tracked.
    // `low_stock` is the filter the parts route reads; `low` (what this asked
    // for until 2026-09-13) is no filter at all, so "what is low" counted
    // every part in the workspace and named the first three of them.
    // Low is judged after each page is read, so one page is the low ones among
    // its 50 parts, not the low ones there are: every page is read.
    const listed = await readerOf(wsApi).listAt("/modules/inventory/parts?low_stock=true", "part");
    if (!listed) return null;
    const items = (listed.whole ? listed.items : listed.some) as Array<{ id?: string; name?: string }>;
    const shown = items.slice(0, 3);
    const said = lowStockSaid(items, listed.whole);
    // The parts it lists open from the bubble: a name with nothing to press
    // was the whole complaint (see mentions.ts).
    const low = shown.flatMap((i) => (i.id && i.name ? [{ kind: "inventory:part", id: i.id, label: i.name }] : []));
    const named = namedRecords(said.detail, low).named;
    return {
      ...said,
      ...(named.length ? { mentions: named } : {}),
      from: "workspace",
    };
  } catch {
    // A read that fails is not an answer. Say nothing and let the AI have it.
    return null;
  }
}

/** "What is low" answered: how many and the first three. A list that was not
 *  read to its end gives at least that many, and never "nothing". */
export function lowStockSaid(items: ReadonlyArray<{ name?: string }>, whole: boolean): { answer: string; detail: string } {
  if (!items.length) return whole ? { answer: "Nothing is low", detail: "nothing to reorder" } : { answer: "I could not check every part", detail: "none of the ones I read is low" };
  return {
    answer: `${whole ? "" : "At least "}${items.length} low on stock`,
    detail: items.slice(0, 3).map((i) => i.name).filter(Boolean).join(", "),
  };
}

/** One search hit as the where answer reads it. */
export interface SearchHit {
  kind?: string;
  id?: string;
  title?: string;
  subtitle?: string;
  /** Where it is, every step up ("Garage shelf, in Garage"), from placement. */
  where?: string;
}

/** "Where is the table saw" answered with where it is. The hit's subtitle is
 *  the record's own summary ("functional"), which answered a where-question
 *  with the saw's state (#8865); its `where` is the place. */
export function whereSaid(name: string, hits: readonly SearchHit[]): { answer: string; detail: string } {
  if (hits.length === 1) {
    const h = hits[0]!;
    return { answer: h.title ?? name, detail: h.where ? `in ${h.where}` : "no place recorded for it yet" };
  }
  return {
    answer: `${countOf(hits.length, "thing")} match "${name}"`,
    detail: hits.map((h) => (h.title ? (h.where ? `${h.title} (in ${h.where})` : h.title) : null)).filter(Boolean).join(", "),
  };
}

// POST /basics/peek — answer a question that is still being typed.
//
// A READ is safe to just do: nothing is written, nothing needs confirming, and
// the answer to "how many parts do I have?" is a number this workspace already
// knows. Making somebody press enter, wait for a model and spend a token to be
// told 47 is three costs for a fact that was sitting right there.
//
// Narrow on purpose. Anything readQuestionOf does not recognise returns null
// and goes to the AI exactly as before, and an ambiguous noun declines rather
// than guessing: a confident wrong number is worse than no number.
// AI-REACH: exempt — reads on the caller's own behalf and writes nothing; the
// assistant has the same reads as tools already
// UI-SCREEN: /scan (the global Ask Cobb composer offers live answers while typing)
basicsRouter.post(
  "/peek",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const body = z
      .object({
        message: z.string().min(1).max(BASICS_MESSAGE_MAX),
        // Which of Cobb's two worlds to answer in. The client already holds
        // this (it renders the whole panel differently either way), and all
        // that rides on it is WHICH true sentence gets shown — not worth an
        // availability check per keystroke to re-derive.
        ai_on: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return badBody(res, body.error);
    // Guarded here as well as in the client: a half-typed word matches nothing
    // useful, and the server should not be doing workspace reads per keystroke
    // for whoever calls it directly.
    if (body.data.message.trim().length < MIN_PEEK_LENGTH) {
      res.json({ answer: null });
      return;
    }
    const found = await workspaceAnswer(req, body.data.message, { aiOn: !!body.data.ai_on, guide: true });
    if (!found) {
      res.json({ answer: null });
      return;
    }
    res.json(found.from === "guide" ? { answer: found.answer, from: found.from } : found);
  }),
);

export interface AttentionBody { items?: unknown[]; unavailable?: unknown; partial?: unknown }

/** What the attention feed's answer says in words. "Nothing needs you" is only
 *  true of what was read, so a source that could not be read, or only in part,
 *  is named beside it. */
export function attentionSaid(body: AttentionBody): { answer: string; detail: string } {
  const items = body.items ?? [];
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const unread = names(body.unavailable);
  const cut = names(body.partial);
  const unreadSaid = [unread.length ? `could not read ${unread.join(", ")}` : "", cut.length ? `only part of ${cut.join(", ")} was read` : ""].filter(Boolean).join("; ");
  return {
    answer: items.length === 0 ? (unreadSaid ? "Nothing found that needs you" : "Nothing needs you") : `${items.length} thing${items.length === 1 ? "" : "s"} need you`,
    detail: [items.length ? "open the dashboard to see them" : unreadSaid ? "" : "nothing waiting", unreadSaid].filter(Boolean).join("; "),
  };
}
