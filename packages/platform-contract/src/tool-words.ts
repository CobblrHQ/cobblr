// What a tool is doing, in words a person reads. One wording for every door an
// assistant comes through: the chat's step list, a script's record in an
// outside assistant's answer, and the workspace's activity log.
//
// "Reading: list records" is the shape of the call. "Reading your locations" is
// what somebody wanted to know.

import { withArticle } from "@cobblr/platform-contract/plural";

/** The record kind's readable half: "core-locations:location" is "location". */
const kindLabel = (id: string): string => id.split(":")[1] ?? id;

/** What a tool is actually doing, not just its name. */
export function describeTool(name: string, args: Record<string, unknown>): string {
  const kind = typeof args.kind === "string" ? kindLabel(args.kind) : "";
  const q = typeof args.q === "string" ? args.q : typeof args.query === "string" ? args.query : "";
  switch (name) {
    case "list_records":
      return kind ? `Reading your ${kind}s` : "Reading your records";
    case "get_record":
      return kind ? `Looking at one ${kind}` : "Looking at a record";
    case "search_records":
      return q ? `Searching for “${q}”` : "Searching your workspace";
    case "list_record_kinds":
      return "Seeing what this workspace holds";
    case "list_actions":
      return "Checking what it can do here";
    case "get_attention":
      return "Checking what needs you";
    case "get_putaway_plan":
      return "Reading your put-away plan";
    case "list_scan_inbox":
      return "Reading your scan inbox";
    case "get_scan_item":
      return "Looking at one scan";
    case "run":
    case "cobblr_run":
      return "Running a script";
    case "types":
    case "cobblr_types":
      return "Looking up what a script can call";
    case "create_record":
      return kind ? `Adding ${withArticle(kind)}` : "Adding a record";
    case "update_record":
      return kind ? `Changing ${withArticle(kind)}` : "Changing a record";
    case "delete_record":
      return kind ? `Removing ${withArticle(kind)}` : "Removing a record";
    case "invoke_action": {
      const made = args.action_id === "platform:create-instance" && args.args && typeof (args.args as { display_name?: unknown }).display_name === "string"
        ? String((args.args as { display_name: string }).display_name)
        : "";
      if (made) return `Making the list ${made}`;
      const id = typeof args.action_id === "string" ? args.action_id.split(":")[1] ?? args.action_id : "";
      return id ? `Running ${id.replace(/-/g, " ")}` : "Running an action";
    }
    case "file_inbox_items": {
      const n = Array.isArray(args.ids) ? args.ids.length : 0;
      const list = typeof args.list === "string" ? args.list : "a list";
      return `Filing ${n} ${n === 1 ? "item" : "items"} into ${list}`;
    }
    default:
      return name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
}
