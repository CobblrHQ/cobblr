// What a printer's report did to its slots, and why (#10067). The words come
// from what the rule DECIDED (followTrays' moves), so a rule that starts asking
// sooner is described as asking sooner with nothing to change here.

import { platform } from "@cobblr/platform-contract";
import { colourFromName } from "@cobblr/platform-contract/colour";
import type { Settled } from "./tray-settle.js";
import { MACHINE_KIND } from "./loaded-spools.js";
import type { Move } from "./filament-follow.js";

export interface SlotSeen {
  /** Null: the printer does not say whether anything is there. */
  present: boolean | null;
  type: string | null;
  color: string | null;
}

export interface SlotLine {
  slot: string;
  said: string;
  rule: string;
  ledTo: string[];
  saw: { before: Record<string, unknown>; after: Record<string, unknown> };
  leftAlone: boolean;
}

const WORDS = ["black", "white", "grey", "silver", "red", "orange", "yellow", "gold", "green", "lime", "teal", "cyan", "blue", "navy", "purple", "violet", "magenta", "pink", "brown", "beige", "natural", "turquoise", "coral", "cream", "lavender", "olive", "burgundy", "peach", "mint"];

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** "#000000" as "black": the nearest everyday colour word. */
export function colourName(hex: string | null): string | null {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const a = rgb(hex);
  let best: { word: string; d: number } | null = null;
  for (const word of WORDS) {
    const h = colourFromName(word);
    if (!h) continue;
    const d = Math.hypot(...rgb(h).map((v, i) => v - a[i]!));
    if (!best || d < best.d) best = { word, d };
  }
  return best?.word ?? null;
}

const what = (s: SlotSeen) => [colourName(s.color), s.type].filter(Boolean).join(" ");

/** What happened to one slot and what the rule made of it, or null when it reads as before. */
export function slotLine(slot: string, before: SlotSeen, now: SlotSeen, moves: readonly Move[], holds: boolean | "answer" | "match"): SlotLine | null {
  const same = before.present === now.present && before.type === now.type && before.color === now.color;
  const mine = moves.filter((m) => m.slot === slot);
  const asked = mine.find((m) => m.kind === "asked");
  const loaded = mine.find((m) => m.kind === "loaded");
  const unloaded = mine.find((m) => m.kind === "unloaded");
  if (same && !asked && !loaded && !unloaded) return null;

  const was = before.present === true || !!before.type;
  const is = now.present === true || !!now.type;
  let said: string;
  if (was && !is) said = `Slot ${slot} was emptied.`;
  else if (!was && is) said = now.type ? `Slot ${slot} was filled with ${what(now)}.` : `Slot ${slot} was filled.`;
  else if (now.type) said = `Slot ${slot} was set to ${what(now)}.`;
  else if (before.type) said = `Slot ${slot}'s filament setting was cleared.`;
  else if (before.present !== now.present) return null;
  else said = `Slot ${slot} changed.`;

  const ledTo: string[] = [];
  let rule: string;
  let leftAlone = false;
  if (unloaded) ledTo.push("Took the spool that was recorded in this slot off the printer.");
  if (asked?.kind === "asked" && asked.alreadyAsked) {
    rule = "This slot already has an open question that was sent. Its answer page follows the current setting without sending another card.";
    ledTo.push("Kept the existing question; nobody was asked twice.");
    leftAlone = true;
  } else if (asked) {
    rule = "A colour or material setting cannot identify a spool, so the question waits for a person.";
    ledTo.push(asked.kind === "asked" && asked.candidates === 0 ? "Asked for a spool to be added: none matched." : "Asked which spool it is.");
  } else if (loaded) {
    rule = "Exactly one spool matches what the printer says, so it is recorded without asking.";
    ledTo.push("Put the matching spool in this slot.");
  } else if (unloaded) {
    rule = "A slot that is empty, or set to something else, no longer holds its old spool.";
  } else if (!is) {
    rule = "An empty slot sends its recorded spool home.";
    ledTo.push("No spool was recorded in this slot, so nothing was moved.");
    leftAlone = true;
  } else if (holds === "answer") {
    rule = "A person's recorded spool answer outranks the printer's colour setting until the slot empties or its material changes.";
    ledTo.push("Kept the spool the person named; no second question was needed.");
    leftAlone = true;
  } else if (!now.type) {
    rule = "Cobblr asks which spool it is once the printer says what kind of filament is in the slot.";
    ledTo.push("The printer had not been told what it is, so nobody was asked.");
    leftAlone = true;
  } else if (holds) {
    rule = "A spool that already matches the slot stays where it is.";
    ledTo.push("The spool recorded in this slot matches, so nobody was asked.");
    leftAlone = true;
  } else {
    rule = "Cobblr asks only when what the printer says about a slot changes in a way it acts on.";
    ledTo.push("Nothing was moved and nobody was asked.");
    leftAlone = true;
  }
  const saw = (s: SlotSeen) => ({ slot, filled: s.present, filament: s.type, colour: colourName(s.color) });
  return { slot, said, rule, ledTo, saw: { before: saw(before), after: saw(now) }, leftAlone };
}


export async function noteTrays(p: { orgId: string; machineId: string; reading: Settled; moves: readonly Move[]; kept?: "answer" | "match" }): Promise<void> {
  const r = p.reading;
  const before = { ...r.before, present: r.before.present ?? null };
  const now = { type: r.type, color: r.color, present: r.present ?? null };
  const line = slotLine(r.slot, before, now, p.moves, p.kept ?? false);
  if (!line) return;
  const spools: string[] = [];
  for (const m of p.moves) if (m.kind === "loaded" || m.kind === "unloaded") spools.push(`${m.kind === "loaded" ? "Loaded" : "Unloaded"} the recorded spool.`);
  const question = p.moves.find((m) => m.kind === "asked");
  const asked = question?.kind === "asked" && !question.alreadyAsked;
  const cardChain = question?.kind === "asked" ? question.cardChain : undefined;
  const [module, entityType] = MACHINE_KIND.split(":") as [string, string];
  await platform().activity.chain(() => platform().activity.explain({
    orgId: p.orgId, ref: { module, entityType, entityId: p.machineId },
    said: line.said,
    because: {
      rule: line.rule, saw: line.saw, subject: `slot:${r.slot}`, ...(cardChain && cardChain !== r.chainId ? { fromChain: r.chainId } : {}),
      ledTo: [`Waited for the reading to stand still since ${r.waitedSince.toISOString()}.`, ...spools,
        ...(asked ? [r.quiet ? "Kept the question open without a message: the reading was noticed after a gap or the old filament returned." : "Kept the question open while other slots gather for one message."] : line.ledTo)],
      leftAlone: line.leftAlone || (asked && r.quiet),
    },
  }), cardChain ?? r.chainId);
}
