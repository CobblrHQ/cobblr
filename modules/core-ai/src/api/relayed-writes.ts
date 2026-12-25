// What an assistant on the relay (a Claude bridge, the self-hosted helper) did
// during a turn. Its tool calls go through POST /chat/writes, not the loop, so
// the loop saw a turn that wrote nothing: "I've set it up, press Confirm" was
// handed back as "no change was proposed, make it now", the assistant offered
// the change again, and one Confirm took 24 screws off for 12.
//
// Two holds. The loop asks what the relay did before it hands a reply back,
// and never asks for a change a second time. And the door answers a change
// this turn already made, alike in every argument, with what it got the first
// time, up to as many as the person asked for.

import { createHash } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { CoreAiDB } from "../db.js";

export interface RelayedWrites {
  offered: number;
  applied: number;
}

/** A change's key as it is kept on the turn: short, and with none of the
 *  bytes jsonb refuses. */
export const relayKeyOf = (callKey: string): string => createHash("sha256").update(callKey).digest("hex").slice(0, 32);

/** The line a turn's relayed changes wait in (serialize-by-key.ts). */
export const relayQueueOf = (turnId: string): string => `relay:${turnId}`;

/** How many changes the relay offered and applied on this turn. */
export async function relayedWritesOf(db: Kysely<CoreAiDB>, turnId: string): Promise<RelayedWrites> {
  const { rows } = await sql<{ how: string; n: string }>`
    select payload->>'relayed' as how, count(*) as n
    from core_ai_chat_turn_events
    where turn_id = ${turnId} and payload ? 'relayed'
    group by 1
  `.execute(db);
  const of = (how: string): number => Number(rows.find((r) => r.how === how)?.n ?? 0);
  return { offered: of("offered"), applied: of("applied") };
}

/** What this turn already answered for the same change, once it has been made
 *  as many times as was asked for. Null when it should run. */
export async function alreadyRelayed(
  db: Kysely<CoreAiDB>,
  turnId: string,
  callKey: string,
  askedFor: number,
): Promise<{ how: "offered" | "applied"; summary: string } | null> {
  const { rows } = await sql<{ how: string; summary: string | null }>`
    select payload->>'relayed' as how, payload->>'summary' as summary
    from core_ai_chat_turn_events
    where turn_id = ${turnId} and payload->>'call_key' = ${callKey}
    order by seq
  `.execute(db);
  if (rows.length < askedFor) return null;
  const last = rows.at(-1)!;
  return { how: last.how === "applied" ? "applied" : "offered", summary: (last.summary ?? "").replace(/^Offered: /, "") };
}

/** The reply of a turn whose changes went through the relay. Never a reason to
 *  ask the assistant again, so whatever is wrong with its words is put right
 *  here: a card still waiting says so, and silence still says something. */
export function relayedReply(text: string, did: RelayedWrites): string {
  const said = text.trim();
  if (!said) return did.applied > 0 ? "Done." : "Press Confirm on the card below to make the change.";
  if (did.applied > 0 || /\bconfirm\b/i.test(said)) return said;
  return `${said}\n\nThis is waiting for you: press Confirm on the card below to make the change.`;
}
