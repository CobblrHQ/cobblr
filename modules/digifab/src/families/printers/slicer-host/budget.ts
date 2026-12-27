// How much a slicer may put on the disk in a day (print from your slicer, #10068), per key and per workspace, asked before
// the body is read; and large sends in turn, because a send holds the whole file in memory.
import type { Kysely } from "kysely";
import { sql } from "kysely";
import type { DigifabDB } from "../../../db.js";

const GB = 1024 ** 3;
export const KEY_BYTES_A_DAY = 5 * GB;
export const WORKSPACE_BYTES_A_DAY = 10 * GB;

/** Bytes on their way in, not yet written down: without them, uploads sent side by side each see an empty day. */
const coming = new Map<string, number>();
const hold = (key: string, bytes: number) => {
  const next = (coming.get(key) ?? 0) + bytes;
  if (next > 0) coming.set(key, next);
  else coming.delete(key);
};

/** Takes `bytes` from today's allowance until `release`, or says why not. */
export async function reserveUpload(db: Kysely<DigifabDB>, orgId: string, keyId: string, bytes: number): Promise<{ release: () => void } | { refused: string }> {
  const day = () => db.selectFrom("digifab_slicer_uploads").select(sql<string>`coalesce(sum(bytes), 0)`.as("n")).where("created_at", ">", new Date(Date.now() - 24 * 3600_000));
  const [own, all] = await Promise.all([day().where("key_id", "=", keyId).executeTakeFirstOrThrow(), day().executeTakeFirstOrThrow()]);
  if (Number(own.n) + (coming.get(keyId) ?? 0) + bytes > KEY_BYTES_A_DAY) return { refused: `This key has sent its ${KEY_BYTES_A_DAY / GB} GB for the day. Try again tomorrow.` };
  if (Number(all.n) + (coming.get(orgId) ?? 0) + bytes > WORKSPACE_BYTES_A_DAY) return { refused: `This workspace has taken its ${WORKSPACE_BYTES_A_DAY / GB} GB from slicers for the day. Try again tomorrow.` };
  hold(keyId, bytes);
  hold(orgId, bytes);
  let held = true;
  return { release: () => { if (!held) return; held = false; hold(keyId, -bytes); hold(orgId, -bytes); } };
}

const LARGE = 32 * 1024 ** 2;
/** Large sends at once across every workspace: each holds its file in memory. */
const AT_ONCE = 2;
const lines = new Map<string, Promise<unknown>>();
let sending = 0;
const waiting: Array<() => void> = [];

async function inTurn<T>(send: () => Promise<T>): Promise<T> {
  if (sending < AT_ONCE) sending++;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await send();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else sending--;
  }
}

/** A large file's send waits its turn: one at a time for a workspace, so one cannot hold up the rest, and few in all. */
export async function oneLargeSend<T>(orgId: string, bytes: number, send: () => Promise<T>): Promise<T> {
  if (bytes < LARGE) return send();
  const mine = (lines.get(orgId) ?? Promise.resolve()).then(() => inTurn(send));
  const after = mine.catch(() => {});
  lines.set(orgId, after);
  void after.then(() => { if (lines.get(orgId) === after) lines.delete(orgId); });
  return mine;
}
