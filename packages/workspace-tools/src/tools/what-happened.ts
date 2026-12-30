import { z } from "zod";
import { apiErrorMessage, toolFail, toolOk } from "../api.js";
import { type WorkspaceTool } from "../tool-kit.js";

interface Hit { kind?: string; id?: string; title?: string; name?: string }

const tool: WorkspaceTool = {
  name: "what_happened",
  description: "Recorded changes, decisions and messages for a record. Answers why, without guessing.",
  mode: "read",
  paging: { by: "one-call", why: "One record and time window, 100 lines at most; narrow from/to for more." },
  params: {
    kind: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional().describe("Instead of id"),
    chain: z.string().optional().describe("A line's chain_id"),
    from: z.string().optional().describe("Default 7 days ago"),
    to: z.string().optional(),
  },
  execute: async (api, args) => {
    const text = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
    let kind = text("kind");
    let id = text("id");
    const name = text("name");
    let record: string | undefined;
    if (!text("chain") && !id) {
      if (!name) return toolFail("Say which record: kind and id, or name.");
      const found = await api.request("GET", `/modules/core-search/search?q=${encodeURIComponent(name)}&per_kind=10${kind ? `&kinds=${encodeURIComponent(kind)}` : ""}`);
      if (found.status >= 400) return toolFail(apiErrorMessage(found, "couldn't look that name up"));
      const hits = ((found.body as { items?: Hit[] }).items ?? []).filter((h) => h.kind && h.id);
      const exact = hits.filter((h) => (h.title ?? h.name ?? "").toLowerCase() === name.toLowerCase());
      const pick = exact.length === 1 ? exact[0]! : hits.length === 1 ? hits[0]! : null;
      const missed = (found.body as { kinds_failed?: string[] }).kinds_failed ?? [];
      if (!hits.length && missed.length) return toolFail(`"${name}" was not found, but ${missed.length} kind${missed.length === 1 ? "" : "s"} of record could not be searched just now. Try again in a moment.`);
      if (!pick) return hits.length ? toolOk({ ask: "Which one is meant?", candidates: hits.slice(0, 8) }) : toolFail(`Nothing here is called "${name}".`);
      [kind, id, record] = [pick.kind!, pick.id!, pick.title ?? pick.name];
    }
    const q = new URLSearchParams({ limit: "100" });
    if (text("chain")) q.set("chain", text("chain"));
    else {
      if (!kind) return toolFail("Say the record's kind with its id.");
      q.set("kind", kind);
      q.set("id", id);
    }
    for (const k of ["from", "to"]) if (text(k)) q.set(k, text(k));
    const res = await api.request("GET", `/what-happened?${q}`);
    if (res.status >= 400) return toolFail(apiErrorMessage(res, "couldn't read what happened"));
    return toolOk({ ...(record ? { record, kind, id } : {}), ...(res.body as object) });
  },
};

export default tool;
