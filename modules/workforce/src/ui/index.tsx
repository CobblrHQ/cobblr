// workforce UI. The host mounts <WorkforceUI /> at /workforce: Today, Workers,
// Hours and Setup, each with its own address.
import { Link, useLocation } from "react-router-dom";
import { HardHat } from "lucide-react";
import { usePageTitle } from "@cobblr/platform-web";
import { WorkforceApi } from "./api.js";
import { Today } from "./Today.js";
import { Workers } from "./Workers.js";
import { Hours } from "./Hours.js";
import { Setup } from "./Setup.js";

export const navItems = [{ label: "Workforce", path: "/workforce", icon: HardHat }];

const TABS = [
  { id: "", label: "Today" },
  { id: "workers", label: "Workers" },
  { id: "hours", label: "Hours" },
  { id: "setup", label: "Setup" },
];

export function WorkforceUI({ orgSlug, getToken }: { orgSlug: string; getToken: () => string | null }) {
  usePageTitle("Workforce");
  const { pathname } = useLocation();
  const path = /\/workforce(?:\/([^/]+))?(?:\/([^/]+))?/.exec(pathname);
  const tab = path?.[1] ?? "";
  const id = path?.[2] ?? null;
  const base = pathname.replace(/\/workforce(\/.*)?$/, "/workforce");
  const api = new WorkforceApi(orgSlug, getToken);
  const nav = TABS.map((t) => (
    <Link
      key={t.id}
      to={t.id ? `${base}/${t.id}` : base}
      aria-current={tab === t.id ? "page" : undefined}
      className={`inline-flex min-h-11 sm:min-h-9 items-center ${tab === t.id ? "font-semibold text-content dark:text-mortar-100" : "text-muted"}`}
    >
      {t.label}
    </Link>
  ));
  const props = { api, orgSlug, nav };
  return (
    <div className="max-w-4xl">
      {tab === "workers" ? <Workers {...props} openId={id} base={base} />
        : tab === "hours" ? <Hours {...props} />
        : tab === "setup" ? <Setup {...props} />
        : <Today {...props} />}
    </div>
  );
}
