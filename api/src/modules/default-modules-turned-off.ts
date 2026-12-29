// A module every workspace is born with, turned off by a person, stays off.
//
// Switching one off deletes its org_modules row, and the reconcile that gives
// every workspace the default set read that missing row as a workspace that
// predates the module and turned it back on at the next boot (DATA-22). The
// choice is kept in org_modules_turned_off; this is the pure rule that reads it.

/** The default modules a workspace still has to be given: not already on, and
 *  not turned off by its people. Pure. */
export function defaultsStillToEnable(wanted: readonly string[], have: ReadonlySet<string>, turnedOff: ReadonlySet<string>): string[] {
  return wanted.filter((m) => !have.has(m) && !turnedOff.has(m));
}
