// Which assistant door a request came through (a session's `ai_door`).
//
// "relay": the in-app chat's read/write grant. "mcp": the MCP endpoint's own
// calls, or an API token the MCP server marks as its own. "code": a script
// the assistant wrote and ran through cobblr_run. Every one is a door with no
// way to show a person a confirmation, and every reader of the session's
// `ai_door` treats a set value as exactly that, so "code" is at least as strict
// as "mcp" wherever it is read. What the owner's own switches open (a switch
// that lets an assistant start a print, say) opens for "mcp" and for nothing
// else: a script a model wrote must never inherit it.
//
// The mark that says "code" is a request header, and a header is safe here
// only because it can only ever take power away: a request that says it came
// from a script is judged as an assistant's, never as a person's, and no
// header makes a request MORE trusted.

/** The header a script's every request carries. */
export const DOOR_HEADER = "x-cobblr-door";

/** The value of DOOR_HEADER that says "this request is a script's". */
export const CODE_DOOR = "code";

export type AiDoor = "mcp" | "relay" | "code";

/** The door a request is, from what signed it and what it says. A relay grant
 *  stays the relay (what signed it decides); a script's mark outranks the
 *  MCP door it is also made through; neither fact: no assistant door. */
export function aiDoorOf(input: { relay: boolean; mcp: boolean; doorHeader: string | string[] | undefined }): AiDoor | null {
  if (input.relay) return "relay";
  const mark = String(Array.isArray(input.doorHeader) ? input.doorHeader[0] : (input.doorHeader ?? "")).trim().toLowerCase();
  if (mark === CODE_DOOR) return "code";
  return input.mcp ? "mcp" : null;
}

/** May the owner's "an assistant may start prints" kind of switch open for
 *  this door? Only the MCP door: not the relay, and never a script's. */
export function ownersSwitchMayOpenFor(door: string | null | undefined): boolean {
  return door === "mcp";
}
