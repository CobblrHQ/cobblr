import { z } from "zod";
import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import { explainRecords } from "../field-meanings.js";
import { FIELDS_PARAM, projectRows } from "../fields.js";
import { fetchKinds } from "../kinds.js";
import { rememberRead } from "../read-memory.js";
import { type WorkspaceTool } from "../tool-kit.js";

const tool: WorkspaceTool = {
  name: "get_record",
  description: "Fetch one record by kind + id. Secrets report presence only; the person must use Reveal on the record.",
  mode: "read",
  paging: { by: "one-call", why: "one record by its id, with all its fields" },
  params: {
    kind: z.string().describe("Entity kind id"),
    id: z.string().describe("Record id"),
    fields: FIELDS_PARAM,
  },
  execute: async (api, args) => {
    const res = await api.request(
      "GET",
      `/entities/${encodeURIComponent(String(args.kind))}/${encodeURIComponent(String(args.id))}`,
    );
    if (res.status >= 400) return toolFail(apiErrorMessage(res, "record not found"));
    rememberRead(api.readerScope, String(args.kind), String(args.id), (res.body as { fields?: unknown }).fields);
    const kinds = await fetchKinds(api).catch(() => []);
    return toolOk(explainRecords(projectRows(res.body, args, kinds), kinds));
  },
};

export default tool;
