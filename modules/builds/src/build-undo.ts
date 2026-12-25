// The way back from recording a build of N: one step, as the action layer
// hands it back. The build action and the Build button's route both answer
// with this, so a build pressed from the sheet can be taken back exactly as
// one made by the assistant is.

export interface BuildUndoStep {
  action_id: "builds:reverse-one";
  args: { build_id: string; qty: number; run_id?: string };
  entity_kind: "builds:build";
  entity_id: string;
}

/** The Undo names the run it takes back: a later run of the same build is not its to undo. */
export function buildUndoStep(buildId: string, qty: number, entityId: string = buildId, runId?: string): BuildUndoStep {
  return { action_id: "builds:reverse-one", args: { build_id: buildId, qty, ...(runId ? { run_id: runId } : {}) }, entity_kind: "builds:build", entity_id: entityId };
}
