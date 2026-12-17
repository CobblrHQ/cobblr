import { captureHttpDelete } from "./deletion-http.js";
import { getHistoryWriterFor } from "./history-store.js";
import type { Request, Response, NextFunction } from "express";
import { baseKindOf, listKinds } from "./entities.js";
import { kindForRoute } from "./entity-saved.js";
import { finishHistoryWrite } from "./history-writes.js";
import { runHistoryWrite, type HistoryWrite } from "./record-history.js";
import { refuseStaleEdit } from "./stale-edit.js";
import { refuseBlindWrite } from "./blind-write.js";
import { withIdentityChanges } from "./identity-changes-http.js";

async function capture(req: Request, res: Response, next: NextFunction, kind: string, id: string): Promise<void> {
  const orgId = req.tenant!.org.id;
  const writer = await getHistoryWriterFor(orgId, kind);
  const read = writer?.snapshot?.bind(writer);
  const before = read ? await read(orgId, id) : null;
  if (!before || !read) { next(); return; }
  // A change to a field hidden from its writer is refused here (#7921): only a
  // value that would change; a whole record sent back as it was passes.
  if (await refuseBlindWrite(req, res, orgId, kind, before)) return;
  // An older form's save over a field changed since is refused here (#7925).
  if (await refuseStaleEdit(req, res, orgId, id, before)) return;
  const write: HistoryWrite = { orgId, kind: await baseKindOf(orgId, kind), id, before, readAfter: () => read(orgId, id), logged: false };
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode >= 300) return json(body);
    void runHistoryWrite(write, async () => {
      try { await finishHistoryWrite(write); json(await withIdentityChanges(write, body)); }
      catch (err) { next(err); }
    });
    return res;
  }) as Response["json"];
  runHistoryWrite(write, next);
}

export function observeModuleHistory(moduleName: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (req.method !== "PATCH" && req.method !== "PUT" && req.method !== "DELETE" && req.method !== "POST") { next(); return; }
      const hit = kindForRoute(await listKinds(), moduleName, req.method, req.path);
      // A create holds nothing yet: any value it gives a field hidden from its writer is a change.
      if (req.method === "POST") {
        if (hit?.created && (await refuseBlindWrite(req, res, req.tenant!.org.id, hit.kind, {}))) return;
        next();
        return;
      }
      const id = req.path.replace(/\/+$/, "").split("/").at(-1);
      // A record's custom fields merged through its update route's `/metadata`
      // sub-route (PATCH /parts/:id/metadata) are a write to that record too.
      if (!hit && (req.method === "PATCH" || req.method === "PUT") && /\/metadata\/?$/.test(req.path)) {
        const parent = req.path.replace(/\/metadata\/?$/, "");
        const of = kindForRoute(await listKinds(), moduleName, "PATCH", parent) ?? kindForRoute(await listKinds(), moduleName, "PUT", parent);
        const recordId = parent.split("/").at(-1);
        if (of && recordId) {
          const orgId = req.tenant!.org.id;
          const writer = await getHistoryWriterFor(orgId, of.kind);
          const now = writer?.snapshot ? await writer.snapshot(orgId, recordId) : null;
          if (now && (await refuseBlindWrite(req, res, orgId, of.kind, now, { asMetadata: true }))) return;
        }
        next();
        return;
      }
      if (!hit || !id) { next(); return; }
      if (req.method === "DELETE") await captureHttpDelete(req, res, next, hit.kind, id);
      else await capture(req, res, next, hit.kind, id);
    } catch (err) { next(err); }
  };
}

export async function observeInstanceHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if ((req.method !== "PATCH" && req.method !== "PUT" && req.method !== "DELETE") || !req.instance || !/^\/[^/]+\/?$/.test(req.path)) { next(); return; }
    if (req.method === "DELETE") await captureHttpDelete(req, res, next, `${req.instance}:item`, req.path.split("/")[1]!);
    else await capture(req, res, next, `${req.instance}:item`, req.path.split("/")[1]!);
  } catch (err) { next(err); }
}
