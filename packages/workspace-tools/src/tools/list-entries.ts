import { z } from "zod";
import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import { type WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  module: "records",
  name: "list_entries",
  description:
    "What was written down about one record over time, newest first: a printer's changes, a hive's treatments. Also says which lists keep entries about it, their types, and the moments since can name.",
  mode: "read",
  paging: { by: "one-call", why: "every dated entry about ONE record, in one call" },
  params: {
    kind: z.string().describe("The record's entity kind id"),
    id: z.string().describe("The record's id"),
    since: z.string().optional().describe("A date (YYYY-MM-DD) or a named moment, e.g. 'last good print'"),
    type: z.string().optional().describe("Entries of this type only"),
  },
  execute: async (api, args) => {
    const said = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const kind = said(args.kind);
    const id = said(args.id);
    if (!kind || !id) return toolFail("kind and id are required");
    const since = said(args.since);
    const type = said(args.type);
    const q = new URLSearchParams({ record_kind: kind, record_id: id, ...(since ? { since } : {}), ...(type ? { type } : {}) });
    const res = await api.request("GET", `/pairings/entries?${q.toString()}`);
    return res.status >= 400 ? toolFail(apiErrorMessage(res, "couldn't read its entries")) : toolOk(res.body);
  },
};

export default tool;
