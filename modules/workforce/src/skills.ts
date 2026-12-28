// Whether somebody may do a thing that needs a certificate. Pure.
import { dayLabel, type Day } from "@cobblr/platform-contract/day";

export interface HeldSkill {
  skill: string;
  expires_on: Day | null;
}

/** A certificate is good through the whole of its last day. */
export const isCurrent = (s: HeldSkill, today: Day) => !s.expires_on || s.expires_on >= today;

export const currentSkills = (held: readonly HeldSkill[], today: Day) => held.filter((s) => isCurrent(s, today)).map((s) => s.skill);

export function skillAnswer(
  worker: { name: string; active: boolean },
  held: readonly HeldSkill[],
  skill: string,
  today: Day,
): { allowed: boolean; reason: string | null; expires_on: Day | null } {
  const found = held.find((s) => s.skill.trim().toLowerCase() === skill.trim().toLowerCase());
  const no = (reason: string) => ({ allowed: false, reason, expires_on: found?.expires_on ?? null });
  if (!worker.active) return no(`${worker.name} is not an active worker.`);
  if (!found) return no(`${worker.name} has no ${skill.trim()} certificate.`);
  if (!isCurrent(found, today)) {
    return no(`${worker.name}'s ${found.skill} certificate expired on ${dayLabel(found.expires_on, { day: "numeric", month: "short", year: "numeric" }, "en-GB")}.`);
  }
  return { allowed: true, reason: null, expires_on: found.expires_on };
}
