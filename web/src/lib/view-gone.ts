import { ApiError } from "./api/client";

/** A block bound to a saved view the workspace no longer has: the read says 404.
 *  The Player says so, where it used to draw an empty block that looked like
 *  "no data" (#9923). */
export function viewIsGone(error: unknown): boolean {
  // 404-is: a-state: the view a block names was deleted, and the block says so instead of drawing nothing
  return error instanceof ApiError && error.status === 404;
}

export const VIEW_GONE_SENTENCE = "This block's view is gone";
export const VIEW_GONE_HELP = "It was removed, or it is not shared with the workspace. Whoever runs this app can point the block at another view.";
export const CODE_WAITING_SENTENCE = "Waiting for the owner to allow this app's custom code";
