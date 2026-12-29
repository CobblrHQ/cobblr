// The kernel's half of platform().blocks: which modules can stop a record, and
// the one ask that puts the question to all of them (contract blocks.ts).

import { isRecordId, type BlockAnswer, type BlockedAct, BlockQuery, BlockSource, CalendarSourceOwner, RecordBlock } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { asWorkspaceItself, currentReader, enforcingRead, unreadableFields } from "./record-access.js";
import { moduleIsOn } from "./calendar-registry.js";

const BLOCK_REASON_FIELDS = ["reason", "note", "notes", "lot", "qty", "quantity"] as const;

const sources = new Map<string, { source: BlockSource; owner: CalendarSourceOwner }>();

export function registerSource(id: string, source: BlockSource, owner: CalendarSourceOwner): void {
  sources.set(id, { source, owner });
}

type IsOn = (orgId: string, module: string) => Promise<boolean>;

/** Every block on the records, and the sources that could not say. A module that is off is not asked. */
export async function read(orgId: string, q: Omit<BlockQuery, "act">, isOn: IsOn = moduleIsOn): Promise<BlockAnswer> {
  const blocks: RecordBlock[] = [];
  const unchecked: BlockAnswer["unchecked"] = [];
  // A ref that is not a record id is not a record: it asks nothing and stops nothing.
  const refs = q.refs.filter((r) => isRecordId(r.id));
  if (!refs.length) return { blocks, unchecked };
  for (const [id, { source, owner }] of sources) {
    if (!(await isOn(orgId, owner.module))) continue;
    const hiddenFields = await unreadableFields(orgId);
    try {
      // The act is the source's to ignore: it answers for every act and the reader filters.
      const reader = await currentReader(orgId);
      const ask = async (db: unknown) => {
        const found = await source(orgId, { ...q, refs, db } as BlockQuery);
        const hidden = reader === null || !found.length ? new Set<string>() : new Set((await sql<{ id: string }>`select id from cobblr_hidden_candidates(${reader}, ${found.map((b) => b.source.id)}::text[]) id`.execute(db as Kysely<unknown>)).rows.map((r) => r.id));
        return { found, hidden };
      };
      const { found, hidden } = q.db
        ? await enforcingRead(orgId, q.db, ask)
        : await asWorkspaceItself(async () => {
          if (reader === null) return { found: await source(orgId, { ...q, refs } as BlockQuery), hidden: new Set<string>() };
          return enforcingRead(orgId, undefined, ask);
        });
      blocks.push(...found.map((b): RecordBlock => (hidden.has(b.source.id) || BLOCK_REASON_FIELDS.some((field) => hiddenFields.has(field))) ? { ...b, source: b.on, qty: null, lot: null, sentence: b.kind === "on-hold" ? "On hold." : "This record cannot go ahead until its checks are cleared.", since: null, clearedBy: "Ask a workspace owner to review the checks.", clearAction: null, clearParams: undefined, mayOverride: false } : b));
    } catch (error) {
      unchecked.push({ source: id, message: !hiddenFields.size && error instanceof Error ? error.message : "The check could not be completed" });
    }
  }
  return { blocks, unchecked };
}

/** A source that throws fails the ask: "could not read the holds" is not
 *  "there are none". */
export async function on(orgId: string, q: BlockQuery & { act: BlockedAct }, isOn: IsOn = moduleIsOn): Promise<RecordBlock[]> {
  const { blocks, unchecked } = await read(orgId, q, isOn);
  if (unchecked.length) throw new Error(`Could not be checked: ${unchecked.map((u) => `${u.source} (${u.message})`).join(", ")}. It did not go ahead, because what stops it could not be read.`);
  return blocks.filter((b) => b.acts.includes(q.act));
}
