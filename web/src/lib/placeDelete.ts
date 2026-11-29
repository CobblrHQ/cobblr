// Deleting a place from any page: the dialog says what goes with it, and the
// toast after it offers Undo, which puts back every place and every thing
// where it was. One copy, so the tree's bulk delete and a place's own page
// cannot say two different things about the same delete.
import { countOf } from "@cobblr/platform-contract/plural";
import { api } from "./api";

export interface WhatGoes {
  places: number;
  things: number;
}

/** The dialog's words, from what the server says would go. */
export function deleteDialogMessage(goes: WhatGoes, several = false): string {
  const it = several ? "them" : "it";
  const parts: string[] = [];
  if (goes.places === 1) parts.push(`The place inside ${it} goes too.`);
  else if (goes.places > 1) parts.push(`The ${countOf(goes.places, "place")} inside ${it} go too.`);
  if (goes.things > 0) {
    const where = goes.places > 0 ? "in there" : "here";
    parts.push(
      `${countOf(goes.things, "thing")} kept ${where} ${goes.things === 1 ? "stays" : "stay"} in your workspace with no place set.`,
    );
  }
  if (parts.length === 0) parts.push("Nothing is kept here.");
  parts.push("You can undo this straight after.");
  return parts.join(" ");
}

/** The permission a place with places inside it needs, for a member (the delete route's own; owners and admins hold it). */
export const DELETE_WITH_PLACES_INSIDE = "core-locations:delete-with-places-inside";

/** One place being deleted, and what the server says goes with it. */
export interface DeleteAsked {
  id: string;
  name: string;
  goes: WhatGoes;
}

/** What a Delete press does, decided before anything is shown (#7921 class 2,
 *  offered means allowed). A place with places inside it is deleted only by
 *  someone holding DELETE_WITH_PLACES_INSIDE: a member without it was shown
 *  "Delete 4 places", confirmed it, and was refused after the confirm. So
 *  `mine` are the places this person's press deletes, and the confirm counts
 *  only those; `asks` go to the door unconfirmed, whose refusal deletes
 *  nothing and opens the sheet that asks an owner or admin. When none are
 *  theirs there is no confirm at all. `mayDeleteInside` null (not known yet)
 *  confirms everything, as before: the door still decides. */
export function deletePlan(
  asked: DeleteAsked[],
  mayDeleteInside: boolean | null,
): { mine: DeleteAsked[]; asks: DeleteAsked[]; confirm: { title: string; message: string; confirmLabel: string } | null } {
  const needsAdmin = (a: DeleteAsked) => a.goes.places > 0 && mayDeleteInside === false;
  const mine = asked.filter((a) => !needsAdmin(a));
  const asks = asked.filter(needsAdmin);
  if (mine.length === 0) return { mine, asks, confirm: null };
  const goes = mine.reduce((g, a) => ({ places: g.places + a.goes.places, things: g.things + a.goes.things }), { places: 0, things: 0 });
  const several = mine.length > 1;
  const title = several || asks.length ? `Delete ${countOf(mine.length, "place")}?` : `Delete "${mine[0]!.name}"?`;
  const names = asks.map((a) => a.name);
  const theirs = names.length
    ? ` ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`} ${names.length === 1 ? "holds" : "hold"} places inside, which an owner or admin deletes: you are asked to request ${names.length === 1 ? "it" : "them"} instead.`
    : "";
  const total = mine.length + goes.places;
  const confirmLabel = !several && !asks.length && goes.places === 0 ? "Delete location" : `Delete ${countOf(total, "place")}`;
  return { mine, asks, confirm: { title, message: deleteDialogMessage(goes, several) + theirs, confirmLabel } };
}

/** What the toast says once it is gone. */
export function deletedSentence(name: string, goes: WhatGoes): string {
  const also = [
    goes.places > 0 ? countOf(goes.places, "place") : null,
    goes.things > 0 ? `${countOf(goes.things, "thing")} taken out` : null,
  ].filter(Boolean);
  return also.length ? `Deleted ${name}, with ${also.join(" and ")}.` : `Deleted ${name}.`;
}

/** What the toast says once Undo has put it back. */
export function restoredSentence(r: { name: string; things: number; leftWhereTheyAre: number; renamedFrom?: string }): string {
  const moved =
    r.leftWhereTheyAre > 0
      ? ` ${countOf(r.leftWhereTheyAre, "thing")} ${r.leftWhereTheyAre === 1 ? "was" : "were"} put somewhere else since, so ${r.leftWhereTheyAre === 1 ? "it stays" : "they stay"} there.`
      : "";
  // A place made since took its name, so it came back as "(restored)" (#4115).
  const as = r.renamedFrom ? ` as ${r.name}, since another ${r.renamedFrom} is there now` : "";
  return `Put ${r.renamedFrom ?? r.name} back${as}${r.things > 0 ? `, with ${countOf(r.things, "thing")} where ${r.things === 1 ? "it was" : "they were"}` : ""}.${moved}`;
}

/** Undo several deletes at once (the tree's bulk delete). */
export async function restorePlaces(slug: string, ids: string[]) {
  const out = [];
  for (const id of ids) out.push(await api.restoreDeletedLocation(slug, id));
  return out;
}
