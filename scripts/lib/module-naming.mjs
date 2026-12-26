// What counts as one module naming another, shared by the isolation lint and
// the coupling census so the two cannot disagree about it again. The lint was
// fixed in #7356 so an action's `changes: "records"` flag no longer reads as
// naming the records module; the census was not, and 342 of its 464 module to
// module lines were that flag (ARCH-08).

/** A module's manifest: module.ts, a family's manifest.ts (spread into it) and
 *  an action's own file in src/actions/. They declare relationships (what a
 *  module requires, subscribes to, changes) rather than reach into another
 *  module's code. */
export function isManifestFile(file) {
  return /\/module\.ts$|\/src\/families\/[a-z0-9-]+\/manifest\.ts$|\/src\/actions\/[^/]+\.ts$/.test(String(file).replace(/\\/g, "/"));
}

/** The line with any action `changes` flag taken out. The flag names the data
 *  family an action writes ("records", "inventory"), never the module of that
 *  name; manifests write it on its own line and inline in a one-line action. */
export function withoutChangesFlag(line) {
  return String(line).replace(/\bchanges\s*:\s*(?:["'`][a-z0-9-]+["'`]|\[[^\]]*\])/g, "changes: _");
}
