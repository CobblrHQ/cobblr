// The kernel's half of platform().blocks: which modules can stop a record, and
// the one ask that puts the question to all of them (contract blocks.ts).

import { isRecordId, type BlockAnswer, type BlockedAct, BlockQuery, BlockSource, CalendarSourceOwner, RecordBlock } from "@cobblr/platform-contract";
import { moduleIsOn } from "./calendar-registry.js";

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
    try {
      // The act is the source's to ignore: it answers for every act and the reader filters.
      blocks.push(...(await source(orgId, { ...q, refs } as BlockQuery)));
    } catch (e) {
      unchecked.push({ source: id, message: e instanceof Error ? e.message.slice(0, 200) : "it did not answer" });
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
