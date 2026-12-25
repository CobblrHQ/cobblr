/** The person's own assistant reading for them: an MCP client or the relay
 *  (the session's ai_door), or Cobb's read tools (x-cobblr-reader). It may
 *  see what the person wrote for themselves on their own records (#4798); a
 *  person sending the header themselves sees only what they can already read
 *  in the app. */
export function readsAsAssistant(req: { session?: { ai_door?: string | null }; headers: Record<string, unknown> }): boolean {
  return !!req.session?.ai_door || String(req.headers["x-cobblr-reader"] ?? "").toLowerCase() === "assistant";
}
