import { useImpersonation } from "../lib/impersonation";
// The ONE column every /me page wears.
//
// It is applied by the layout and not by the page for the same reason
// ConfigPageHeader draws the header: a decision re-made per page is a decision
// that drifts. Before this, nine /me pages carried five different widths and
// three centring behaviours (see lib/account-nav.ts).

import { Outlet, useLocation } from "react-router-dom";
import { accountColumnFor } from "../lib/account-nav";
import { AccountCrumb, AccountPageHeader } from "./AccountPageHeader";

export function AccountLayout() {
  const { pathname } = useLocation();
  const imp = useImpersonation();
  if (imp && /^\/me(?:\/|$)/.test(pathname)) return <p role="status">Not available while viewing as somebody.</p>;
  return (
    <div className={accountColumnFor(pathname)}>
      <AccountCrumb />
      <AccountPageHeader />
      <Outlet />
    </div>
  );
}
