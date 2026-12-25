// Which models are given scripts (cobblr_run, cobblr_types) in the chat. The
// one place it is decided, and it starts empty: a model that cannot write a
// working script spends the turn on failed ones, so each is added only after
// scripts/bench-action-rail.ts --scripts scored it no worse with them than
// without, at no more tokens per answer (docs/design-decisions/mcp-code-mode.md).
//
// An outside assistant is not on this list. It is offered the same two tools
// whatever model it runs, because its owner chose the model and Cobblr is not
// told which it is.

export interface ScriptModel {
  /** The provider's id, as the router names it. */
  provider_id: string;
  /** The model's id, exactly as it is asked for. */
  model: string;
  /** The bench run that put it here: the date, and both scores. */
  bench: string;
}

export const SCRIPT_MODELS: readonly ScriptModel[] = [];

export interface AskedModel {
  provider_id: string;
  model: string;
}

/** Whether a chat answered by any of these models is given scripts. Every one
 *  has to be listed: the router moves to the next when the first is busy, and
 *  the tools have gone out by then. No model known is a no. */
export function scriptsFor(asked: readonly AskedModel[], list: readonly ScriptModel[] = SCRIPT_MODELS): boolean {
  return asked.length > 0 && asked.every((a) => list.some((m) => m.provider_id === a.provider_id && m.model === a.model));
}
