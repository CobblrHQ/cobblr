// A machine with an open problem, or a job a person stopped, takes no new work (a stopped job never, a
// machine unless the person starting it says they know). Both are other modules' records; this asks the
// platform (platform().blocks) with the machine the device is linked to and the build the job makes
// for, so no module imports another. A source that could not be read refuses too.

import { actionActed } from "@cobblr/platform-contract/action-result";
import type { Kysely } from "kysely";
import { blockDecision, platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "./db.js";

export interface StartKnowing {
  /** The caller knows the machine has a problem and starts anyway: the problem records who did. */
  despite_problem?: boolean;
  userId?: string | null;
  knownProblemIds?: string[];
}

/** The machine record a job or a device stands for: the job's own link, else the link of its device. */
export async function machineOfTarget(db: Kysely<DigifabDB>, t: { connection_id: string | null; target_device: string | null; linked_machine_id?: string | null }): Promise<string | null> {
  if (t.linked_machine_id) return t.linked_machine_id;
  if (!t.connection_id || !t.target_device) return null;
  return (await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", t.connection_id).where("remote_device_id", "=", t.target_device).executeTakeFirst())?.machine_id ?? null;
}

/** What a start door was told: `despite_problem` from the body, and who is asking. A door with no body still answers. */
export function knowingOf(body: unknown, userId: string | null): StartKnowing {
  const said = (body as { despite_problem?: unknown } | null | undefined)?.despite_problem === true;
  return { despite_problem: said, userId };
}

/** Why this work cannot start now (the machine's problem or the job's stop, in their own words), or null. `what` says what is being started. */
export async function machineProblemRefusal(db: Kysely<DigifabDB>, orgId: string, t: { connection_id: string | null; target_device: string | null; linked_machine_id?: string | null; linked_build_id?: string | null }, what: string, knowing: StartKnowing = {}): Promise<string | null> {
  const machineId = await machineOfTarget(db, t);
  const refs = [...(machineId ? [{ kind: "machines:machine", id: machineId }] : []), ...(t.linked_build_id ? [{ kind: "builds:build", id: t.linked_build_id }] : [])];
  if (!refs.length) {
    if (knowing.despite_problem && knowing.knownProblemIds === undefined) knowing.knownProblemIds = [];
    return null;
  }
  const answer = await platform().blocks.read(orgId, { refs });
  if (knowing.despite_problem && knowing.knownProblemIds === undefined) knowing.knownProblemIds = answer.blocks.filter((b) => b.mayOverride).map((b) => b.source.id);
  const d = blockDecision(answer, { act: "start", knowing: knowing.despite_problem === true });
  if (d.knew.some((b) => !knowing.knownProblemIds?.includes(b.source.id))) return "A new machine problem was reported. Review it before starting work.";
  if (d.refusal) return d.refusal;
  for (const k of d.knew) {
    try {
      const noted = await platform().actions.invoke("machines:note-started-despite-problem", {
        orgId,
        userId: knowing.userId ?? null,
        entity: { kind: k.on.kind, id: k.on.id },
        args: { what },
        event: { name: null, payload: {}, actor: { user_id: knowing.userId ?? null, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
      });
      if (!actionActed(noted)) throw new Error("not noted");
    } catch {
      return "The machine has an open problem, and who started work on it despite that could not be written down, so it was not started. Try again.";
    }
  }
  return null;
}
