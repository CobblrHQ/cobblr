export interface ViewerPage {
  path: string;
  title: string;
  read: string;
  records?: boolean;
  source?: string;
  aliases?: readonly string[];
}

export const VIEWER_PAGES: readonly ViewerPage[] = [
  { path: "/", title: "Shop overview", read: "/modules/builds/material-outlook", source: "builds:material-outlook" },
  { path: "/inventory", title: "Inventory", read: "/modules/inventory/parts", records: true, aliases: ["/inventory/parts", "/inventory/items"] },
  { path: "/builds", title: "Builds", read: "/modules/builds/builds", records: true },
  { path: "/builds/planned", title: "Planned builds", read: "/modules/builds/schedule" },
  { path: "/builds/schedule", title: "Schedule", read: "/modules/builds/schedule" },
  { path: "/builds/material-outlook", title: "Material outlook", read: "/modules/builds/material-outlook", source: "builds:material-outlook" },
  { path: "/projects", title: "Projects", read: "/modules/projects/projects", records: true },
  { path: "/projects/tasks", title: "Tasks", read: "/modules/projects/tasks", records: true },
  { path: "/floor", title: "Machine floor", read: "/modules/digifab/fleet", source: "digifab:floor", aliases: ["/machines", "/digifab", "/station/floor"] },
  { path: "/sales", title: "Sales", read: "/modules/sales/orders", records: true },
  { path: "/purchases", title: "Purchases", read: "/modules/purchases/orders", records: true },
  { path: "/people", title: "People", read: "/people" },
  { path: "/apps", title: "Apps", read: "/modules/core-apps/apps", records: true, aliases: ["/app"] },
];

export const VIEWER_SHELL = {
  phoneBar: ["/", "/inventory", "/floor"],
  search: false, notifications: false, chat: false, feedback: false,
  scan: false, install: false, push: false,
} as const;

export function viewerPageAt(pathname: string): { page: ViewerPage; read: string; record: boolean } | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  for (const page of [...VIEWER_PAGES].sort((a, b) => b.path.length - a.path.length)) {
    for (const base of [page.path, ...(page.aliases ?? [])]) {
      if (path === base) return { page, read: page.read, record: false };
      if (!page.records || !path.startsWith(`${base}/`)) continue;
      const id = path.slice(base.length + 1);
      if (!id || /[/]|^(new|create|import|export|settings)$/.test(id)) continue;
      if (page.path === "/apps" && !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) continue;
      if (page.path !== "/apps" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) continue;
      return { page, read: `${page.read}/${encodeURIComponent(id)}`, record: true };
    }
  }
  return null;
}
