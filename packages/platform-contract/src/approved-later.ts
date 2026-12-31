// Machine actions an assistant may ask its owner for, to be approved later.
//
// A yes read an hour from now may meet a bed that is no longer clear, so an
// action that moves or heats a machine is never left waiting for one (#10228).
// An id is here only when a late yes is as safe as an early one, with the
// reason, and only when its planner says in words what would happen: the card
// shows those lines, and a plan that reads differently by the time of the yes
// runs nothing.
//
// A closed list, pinned by its test. Adding to it is the owner's decision.

export const APPROVED_LATER: Readonly<Record<string, string>> = {
  "digifab:change-material":
    "It starts only while the printer is idle and heats only filament that is already in it. Every step after that waits for the person standing at the printer, and the printer cools down when nobody does.",
};

export const mayBeApprovedLater = (actionId: string): boolean => Object.hasOwn(APPROVED_LATER, actionId);
