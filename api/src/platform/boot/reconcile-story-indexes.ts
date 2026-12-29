// PERMANENT RECONCILE: missing or interrupted story indexes are repaired on boot.
// BORN WITH: nothing (these are shared directory indexes, including for a fresh install).
import { bootPass } from "../boot-passes.js";
import { reconcileStoryIndexes } from "../story-indexes.js";

export default bootPass({ name: "reconcileStoryIndexes", phase: "background", run: () => reconcileStoryIndexes() });
