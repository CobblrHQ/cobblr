// A sentence a module answers by LOOKING first.
//
// `exposes.commands` in a manifest is a template with blanks: it binds words
// and always produces the same shape of change. "Delete empty shelves" and
// "add 10 zip ties to the garage shelf" can't be bound that way, because which
// records they mean has to be read from the workspace. A module registers such
// a command beside the action it proposes:
//
//   platform().actions.registerHandler("inventory.adjust-stock", …);
//   platform().actions.registerCommand(ADD_STOCK);
//
// The module says which sentences and what it would do. core-ai does the rest:
// it matches, it offers nothing for a sentence that says not to, it draws the
// card, and it runs the plan through the same ledger as any other change.
//
// Keep them in the module's src/commands.ts, exported as `commands`, with no
// import that needs a server: core-ai's corpus reads that file from every
// module and checks each sentence against all of them.

/** One change a plan makes, as the ledger records it. */
export interface CommandOperation {
  tool: "create" | "update" | "delete" | "action";
  entity_kind: string;
  /** Which record, for the operations that act on one. A template command
   *  binds this from what it is told; one that looks works it out. */
  entity_id?: string;
  action_id?: string | null;
  /** create/update fields, or an action's args. */
  payload: Record<string, unknown>;
}

export interface PlanSection {
  /** Names the section across a re-computation of the same sentence, so a
   *  run can say which one: "into:<list>" or "new:<list>". */
  key: string;
  /** "4 into Groceries", "2 into a new Spices section". */
  heading: string;
  /** The records it moves, by id and kind, so each is a link on the card;
   *  `why` is the word that put it there when that was the table's own
   *  vocabulary rather than the person's ("seasoning"). */
  lines: Array<{ id: string; title: string; kind?: string; why?: string }>;
  operations: CommandOperation[];
  note?: string;
}

/** What a command would do, worked out from the workspace as it is now. */
export interface CommandPlan {
  /** What the confirm card says, in a sentence a person can check. */
  summary: string;
  /** A true thing about the plan that is not part of it: what it found and
   *  did NOT touch. "5 more tea are in other lists" belongs here, because a
   *  plan that quietly moves 2 of 7 is precise and unhelpful, and one that
   *  moves all 7 when the page held 2 is helpful and wrong. A SENTENCE, never
   *  a list: the records it counts are `also`, one bullet each on the card,
   *  and the sentence ends where that list begins (the owner, 2026-09-13,
   *  on a note that hid five records behind "and 2 more" in parentheses). */
  note?: string;
  /** Everything it touches, one per line, by what a person calls it. The
   *  summary names a few; this is the whole list, for the card to fold. */
  lines?: string[];
  operations: CommandOperation[];
  /** What the plan saw in its scope and did NOT take, by id and kind: the
   *  records the word did not reach, every one, so the card draws each as
   *  its own record link. `why` says what kept it out when the reason is
   *  per record ("no category"). A later card can be built from these when
   *  the model names some of them as covered after all. */
  also?: Array<{ id: string; title: string; kind?: string; why?: string }>;
  /** The continuation after the list: what pressing Enter would do about
   *  the records the plan left ("Send the message and Cobb will look through
   *  them."). Its own line, so the reply card, where the message has been
   *  sent, can leave it out. */
  hint?: string;
  /** The label over the records the plan left, with their count: "Left in
   *  Inventory, could not tell (6):". A block of records under a sentence
   *  that read like a plan had the person asking why they were listed (the
   *  owner, 2026-09-13); the label says what the block is. */
  leftHeading?: string;
  /** Where the plan puts things, for that later card to put more. */
  to?: { name: string; label: string };
  /** One per destination: what goes where, with only that destination's
   *  operations (a new list's create included), so the card can offer each
   *  on its own and the whole is their sum. The flat `operations` is exactly
   *  the concatenation, in order. Always present on a plan that groups by
   *  destination, even with one group left: a card holding a section's key
   *  from before the other part ran must still be able to name it. The card
   *  draws sections only when there are two or more. */
  sections?: PlanSection[];
}

/** A kind as a command reads it: what the workspace calls it, and which field
 *  says two of them are in the same place. */
export interface CommandKind {
  id: string;
  display_name?: string | null;
  module_name?: string | null;
  instance_name?: string | null;
  duplicate_scope?: string | null;
}

/** One list as it was read. A list that was not finished has no `items`, only
 *  `some`, so a plan can't take part of a list for all of it without saying
 *  which it has: every command once read the first page as the whole (#10309). */
export type ListRead =
  | { whole: true; items: unknown[] }
  | {
      whole: false;
      /** The records that were read, from the top. */
      some: unknown[];
      /** How many there are, when the workspace says. */
      total?: number;
      /** True when a page could not be read; false when there were more than a
       *  command reads. */
      failed: boolean;
    };

/** The workspace as the person asking may see it. Reads only: a command
 *  changes nothing, it says what it would change. */
export interface CommandReader {
  /** A workspace path ("/modules/inventory/parts?q=zip"). Never throws on an
   *  error status; read the status or the body. */
  get(path: string): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Every kind the workspace has turned on. */
  kinds(): Promise<CommandKind[]>;
  /** The records of one kind, every page of them up to a ceiling, or null when
   *  they can't be read. A plan that would act on what is MISSING from a list
   *  that is not whole must offer nothing. What was not finished is said on
   *  the offer by core-ai, with how many were read of how many. */
  list(kind: string): Promise<ListRead | null>;
  /** The same for one of the module's own list addresses, when the plan needs
   *  what only that answers (a part's place by name): `{items, next_cursor}`,
   *  asked for without `limit` or `cursor`. `noun` is what one of them is
   *  called ("part"). Never read a list with `get`: that is one page of it. */
  listAt(path: string, noun: string): Promise<ListRead | null>;
}

export interface CommandContext {
  read: CommandReader;
  /** What was typed. */
  message: string;
  /** The records the person had selected, when they had any: the scope. */
  selectionIds?: string[];
  /** The kind the page on screen lists, when it lists one. */
  pageKind?: string;
}

/** What a command may do: run one of the module's own actions (or one of the
 *  platform's), or write a record of one of the module's own kinds. */
export type CommandProposal = { action: string } | { write: "create" | "update" | "delete"; kind: string };

export interface ModuleComputedCommand {
  /** "<module>:<what>", as an action is named. */
  id: string;
  /** The sentences that mean it. Narrow: "are there any duplicates?" is a
   *  question and must not match. No `g` or `y` flag. A sentence that says NOT
   *  to, or asks about it, never reaches this (core-ai's gate). */
  match: RegExp;
  /** Shown in the offer before anything is run. */
  template: string;
  description: string;
  /** Everything the plan can contain. Checked when the command registers, so
   *  a command for an action that does not exist never starts; and checked
   *  again on each plan, so it never offers something it did not say. */
  proposes: readonly CommandProposal[];
  /** Commands of other modules this one wins over when both claim a sentence,
   *  by id. Two that both claim one and say nothing are offered as a choice. */
  over?: readonly string[];
  /** What it would do, or null when there is nothing to do. */
  plan(ctx: CommandContext): Promise<CommandPlan | null>;
  /** What to say when the message was sent and `plan` found nothing to offer:
   *  which two parts fit, or that none does. Null to say nothing. */
  instead?(ctx: CommandContext): Promise<{ answer: string; detail: string } | null>;
}

/** Is this operation one the command said it proposes? */
export function commandProposes(command: Pick<ModuleComputedCommand, "proposes">, op: CommandOperation): boolean {
  return command.proposes.some((p) => ("action" in p ? op.tool === "action" && op.action_id === p.action : op.tool === p.write && op.entity_kind === p.kind));
}
