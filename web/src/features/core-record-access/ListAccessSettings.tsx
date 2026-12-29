import { useState } from "react";
import { useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { useActiveOrg } from "../../auth/ActiveOrgContext";
import { api, type ModuleInstance } from "../../lib/api";
import { deferredPiece } from "../../lib/lazy-preload";

// Drawn after a tap, and this file is in every page's frame: the panel's code comes with the tap.
const RecordAccessPanel = deferredPiece(() => import("./panel").then((m) => ({ default: m.RecordAccessPanel })), <p role="status" className="text-sm text-muted">Loading…</p>);

export function CurrentListAccessSettings() {
  const { activeSlug: slug } = useActiveOrg();
  const location = useLocation();
  const path = location.pathname.replace(/^\/+|\/+$/g, "");
  const atList = !!path && !path.includes("/");
  const lists = useQuery({ queryKey: ["instances", slug], queryFn: () => api.listInstances(slug), enabled: !!slug && atList, staleTime: 30_000 });
  const modules = useQuery({ queryKey: ["org-modules", slug], queryFn: () => api.orgModules(slug), enabled: !!slug && atList, staleTime: 30_000 });
  const inst = lists.data?.items.find((item) => item.instance_name === path || (item.is_default && item.module_name === path));
  if (!inst || !atList || !modules.data?.items.some((module) => module.name === inst.module_name && module.instanceability === "multi")) return null;
  return <ListAccessSettings key={inst.id} slug={slug} inst={inst} />;
}

export function ListAccessSettings({ slug, inst }: { slug: string; inst: ModuleInstance }) {
  const [open, setOpen] = useState(false);
  return <details className="rounded-md border border-line p-3 mb-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm">{inst.display_name} {inst.is_private && <span className="inline-flex items-center gap-1"><Lock size={12} aria-hidden /> Private</span>} · List access settings</summary>
    {open && <RecordAccessPanel ctx={{ slug, kind: "platform:instance", entityId: inst.id, entityTitle: inst.display_name }} />}
  </details>;
}
