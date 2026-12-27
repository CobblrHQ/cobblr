import type { Request, Response } from "express";

import { VIEWER_PAGES } from "@cobblr/platform-contract/viewer-pages";
import type { AppSourceListing } from "@cobblr/platform-contract/app-sources";
import { viewerMayReadSource, READ_METHODS, VIEWER_REFUSAL, viewerMayRequest, viewerProjection, type ViewerVisibility } from "@cobblr/platform-contract/viewer-reads";
export { viewerMayRequest, viewerProjection, VIEWER_REFUSAL, type ViewerVisibility } from "@cobblr/platform-contract/viewer-reads";

export function guardViewer(req: Request, res: Response, visibility: ViewerVisibility): boolean {
  const match = /^\/api\/v1\/orgs\/[^/]+(\/[^?]*)?/.exec(req.originalUrl);
  const path = match?.[1] || "/";
  if (!viewerMayRequest(req.method, path, req.query as Record<string, unknown>, visibility)) {
    res.status(403).json({ error: READ_METHODS.has(req.method) ? { code: "viewer_not_shared", message: "This read is not available to a shop viewer." } : VIEWER_REFUSAL });
    return false;
  }
  if (!res.locals.viewerProjection) {
    res.locals.viewerProjection = true;
    const json = res.json.bind(res);
    const project = (value: unknown) => {
      if (path === "/instances" && value && typeof value === "object" && "items" in value && Array.isArray(value.items)) return { items: value.items.filter((item: Record<string, unknown>) => VIEWER_PAGES.some(page => page.read.split("/")[2] === item.module_name && viewerMayRequest("GET", page.read, {}, visibility))).map((item: Record<string, unknown>) => ({ id: item.id, module_name: item.module_name, instance_name: item.instance_name, title: item.title ?? item.display_name, is_default: item.is_default === true })) };
      if (["/app-sources", "/modules/core-apps/sources"].includes(path) && value && typeof value === "object" && "items" in value && Array.isArray(value.items)) return viewerProjection({ items: value.items.filter((item: AppSourceListing) => viewerMayReadSource(item)) }, visibility);
      return viewerProjection(value, visibility);
    };
    res.json = ((value: unknown) => json(project(value))) as typeof res.json;
    const send = res.send.bind(res);
    res.send = ((value: unknown) => {
      if (typeof value === "string" && /application\/json/i.test(String(res.getHeader("Content-Type") || ""))) {
        try { return send(JSON.stringify(project(JSON.parse(value)))); } catch { return send("{}"); }
      }
      if (typeof value === "string" || Buffer.isBuffer(value)) { res.status(403); res.removeHeader("Location"); res.removeHeader("Content-Disposition"); res.type("application/json"); return send(JSON.stringify({ error: { code: "viewer_not_shared", message: "This export is not available to a viewer." } })); }
      return send(value);
    }) as typeof res.send;
  }
  return true;
}
