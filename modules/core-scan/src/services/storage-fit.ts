// Does where it IS contradict how it must be KEPT?
//
// The whole reason those are two separate facts. Neither answers the question
// alone, and the answer is the only thing in this area worth interrupting
// somebody for: it is a fact about food going off, not a prediction about
// shopping.
//
// WHY THIS LIVES IN core-scan. The first attempt put it in inventory, and the
// isolation lint refused it - inventory would have had to import
// storageMismatch from here. That refusal was pointing at a design error, not
// an import error: the module that DEFINES what a storage requirement means is
// the one that should decide what contradicts it. core-scan owns the vocabulary
// and derives the value, so it owns the check.
//
// Nothing here knows about inventory. The record and the location are both read
// through platform.entities.lookup, so this works for ANY kind that carries a
// storage_requirement - a scanned asset, a future perishables module - without
// naming one.
//
// It rides core-placement.placed rather than sweeping: the check costs nothing
// at rest and fires at the moment the mistake is made, which is when it is
// cheapest to fix. A sweep would re-ask the same question about the same
// unmoved jar every hour.

import { platform } from "@cobblr/platform-contract";
import { StorageWarnBatcher } from "./storage-warn-batch.js";
import { storageMismatch, type StorageRequirement } from "./storage-requirement.js";

let registered = false;

/** Kinds whose containment says nothing about temperature. A part moved inside
 *  another part (a spare into a toolbox) is not a storage decision. */
/** One batcher for the process. The flush is the only thing that talks to
 *  notifications, so "how we say it" lives in storage-warn-batch and "who we
 *  tell" lives here. */
const warnBatcher = new StorageWarnBatcher(async (orgId, batch) => {
  const members = await platform().notifications.orgMemberIds(orgId);
  for (const userId of members) {
    try {
      await platform().notifications.dispatch({
        orgId,
        userId,
        eventType: "core-scan.storage.mismatch",
        message: batch.message,
        // One misplaced thing → open it and move it. A batch spanning several
        // has nowhere honest to point, and says so rather than picking one.
        ...(batch.link_url
          ? { link_url: batch.link_url }
          : {
              no_link_reason:
                "several things in several places; each is named in the message",
            }),
        module: "core-scan",
        priority: batch.priority,
        payload: { count: batch.count },
      });
    } catch (err) {
      console.warn("[core-scan] storage-fit notify failed:", (err as Error).message);
    }
  }
});

const LOCATION_KIND = "core-locations:location";

/** Names of the container and everything it is inside, innermost first.
 *  Capped: a malformed chain must not spin, and nothing real is nested deeply. */
/** Does this place CONTAIN somewhere that satisfies the requirement?
 *
 *  One level only, deliberately: "the fridge is in the kitchen" is the relation
 *  worth forgiving, while a suitable box three rooms deep says nothing about
 *  where the item actually is. */
// Locations nest through core-locations' own parent_id, which placement
// does not carry (placement-and-containment.md keeps the tree there). So
// "what is in this place" and "what is this place in" are BOTH reads: what
// placement holds, and the tree. Read through placement alone, a Kitchen
// with a Fridge made as a sub-location looked like a kitchen with nothing
// cold in it, and Shelf 2 inside that Fridge had no fridge above it; the
// same blindness answered "what's in the garage?" with "empty" (#3250).

/** The sub-locations directly under a location, by the tree. */
async function subLocationsOf(orgId: string, containerId: string): Promise<Array<{ id: string; title: string }>> {
  const res = await platform().entities.list(orgId, LOCATION_KIND, { filter: { parent_id: containerId }, limit: 40 });
  return (res.items ?? []).map((e) => ({ id: e.id, title: e.title })).filter((e) => !!e.title);
}

async function hasSuitableChild(
  orgId: string,
  containerId: string,
  requirement: StorageRequirement,
): Promise<boolean> {
  try {
    const kids = await platform().placement.contents({
      orgId,
      container: { kind: LOCATION_KIND, id: containerId },
    });
    for (const kid of kids.slice(0, 40)) {
      const resolved = await platform().entities.lookup(orgId, kid.kind, kid.id);
      if (resolved?.title && storageMismatch(requirement, resolved.title) === null) return true;
    }
    for (const sub of await subLocationsOf(orgId, containerId)) {
      if (storageMismatch(requirement, sub.title) === null) return true;
    }
  } catch {
    // Unreadable contents must not invent a warning OR silence a real one:
    // falling through to `false` keeps the pre-existing behaviour.
  }
  return false;
}

async function ancestorNames(orgId: string, containerId: string): Promise<string[]> {
  const names: string[] = [];
  let ref: { kind: string; id: string } | null = { kind: LOCATION_KIND, id: containerId };
  for (let hop = 0; hop < 8 && ref; hop++) {
    const resolved = await platform().entities.lookup(orgId, ref.kind, ref.id);
    if (resolved?.title) names.push(resolved.title);
    const up = await platform().placement.containerOf({ orgId, containee: ref });
    // Only keep walking through LOCATIONS. A location inside a machine is not a
    // temperature statement about the machine. A location placed nowhere may
    // still sit inside another by the tree.
    const parentId = typeof resolved?.fields?.parent_id === "string" ? resolved.fields.parent_id : null;
    ref = up && up.kind === LOCATION_KIND ? { kind: up.kind, id: up.id } : parentId ? { kind: LOCATION_KIND, id: parentId } : null;
  }
  return names;
}

export function registerStorageFitCheck(): void {
  if (registered) return;
  registered = true;

  // SAYS-WHY: the native writer records this storage rule; warnBatcher sends through notifications.dispatch with channel outcomes.
  platform().events.on("core-placement.placed", "core-scan", async (payload: unknown) => {
    const p = (payload ?? {}) as {
      orgId?: string;
      containeeKind?: string;
      containeeId?: string;
      containerKind?: string;
      containerId?: string;
    };
    if (!p.orgId || !p.containeeKind || !p.containeeId) return;
    if (p.containerKind !== LOCATION_KIND || !p.containerId) return;

    try {
      const record = await platform().entities.lookup(p.orgId, p.containeeKind, p.containeeId);
      if (!record) return;

      // Custom field values live in metadata on a resolved entity.
      const md = (record.fields?.metadata as Record<string, unknown> | undefined) ?? {};
      const requirement = md.storage_requirement as StorageRequirement | undefined;
      // No requirement means we genuinely do not know how this must be kept.
      // Saying nothing is the honest answer; guessing would put a false warning
      // on exactly the items this exists to protect.
      if (!requirement) return;

      // Walk the whole containment chain, not just the immediate container.
      // "Shelf 2" inside the Fridge is refrigerated; reading only the container
      // it was dropped into would call that a mismatch and ping every member at
      // `high`, which is the priority that bypasses digests. A false alarm on
      // that channel is how the whole check gets muted.
      const chain = await ancestorNames(p.orgId, p.containerId);
      if (chain.length === 0) return;
      // Satisfied if ANY ancestor satisfies it: the fridge does not stop being a
      // fridge because there is a shelf in the way.
      const satisfied = chain.some((name) => storageMismatch(requirement, name) === null);
      if (satisfied) return;

      // UNSPECIFIED IS NOT WRONG. A Kitchen that CONTAINS a Fridge is where a
      // person naturally files a shop - "put the groceries in the kitchen" - and
      // it is not a claim that the milk is sitting on the floor. Warning there
      // fires on the single most common way food is filed, which is how a
      // warning becomes noise and then gets muted.
      //
      // So: if the place has a suitable child, this is imprecision, not a
      // mistake, and the app says nothing. A tomato in the Garage still warns,
      // because a garage contains no fridge.
      if (await hasSuitableChild(p.orgId, p.containerId, requirement)) return;
      const mismatch = storageMismatch(requirement, chain[0]!);
      if (!mismatch) return;

      // Warn once per place. Re-organising a cupboard should not re-ping for
      // every item every time it is picked up and put back. Stored on the
      // record rather than in a new table: one key, no migration, and it clears
      // itself the moment the thing is put somewhere sensible.
      const warnedFor = md.storage_warned_for;
      if (typeof warnedFor === "string" && warnedFor === p.containerId) return;
      try {
        await (await platform().entities.getWriter(p.orgId, p.containeeKind))?.update(p.orgId, p.containeeId, {
          metadata: { ...md, storage_warned_for: p.containerId },
        });
      } catch {
        // Not being able to remember must not stop the warning; a repeat is
        // better than a silence.
      }

      // event-loss-ok: Filing, placement and stock changes use their own saved writes and deliveries; this scan activity notice is optional.
      platform().events.emit("core-scan.storage.mismatch", {
        orgId: p.orgId,
        entityKind: p.containeeKind,
        entityId: p.containeeId,
        name: record.title,
        requirement: mismatch.requirement,
        location: mismatch.location,
      });

      // And tell somebody - ONCE for the whole shop.
      //
      // This used to dispatch here, per placement, at `high` so it skipped the
      // digest. The urgency reasoning was about one item ("your ice cream is in
      // a cupboard, read tomorrow, is a message about a puddle") and never about
      // how food actually arrives: filing a shop sent one DM per line.
      //
      // The batcher holds a workspace's warnings for a beat and sends one
      // message; `frozen` still earns the interruption, `refrigerated` joins the
      // person's own delivery window. See storage-warn-batch.ts.
      // storageMismatch never returns `ambient` (it answers null for it), but
      // the type cannot say so - narrow here rather than widening the batcher,
      // which would make "ambient food is in the wrong place" expressible.
      if (mismatch.requirement !== "ambient") {
        const link = await platform()
          .entities.recordAddressForEntity(p.orgId, p.containeeKind, p.containeeId)
          .catch(() => undefined);
        warnBatcher.add(p.orgId, {
          name: record.title,
          requirement: mismatch.requirement,
          location: mismatch.location,
          ...(link ? { link } : {}),
        });
      }
    } catch (err) {
      // A check that cannot run must never break the move that triggered it.
      console.warn("[core-scan] storage-fit check skipped:", (err as Error).message);
    }
  }, "The recorded storage requirement contradicts the new place, including its ancestors and suitable children. Warn once per place and gather warnings into one message for the shopping trip.");
}
