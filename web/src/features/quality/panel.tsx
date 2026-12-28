// Quality's panel on a part, a job or an order, given this app's sign-in.
import { QualityPanel } from "@cobblr/quality/ui";
import type { EntityDetailPanelCtx } from "../../panels/types";
import { getToken } from "../../lib/api";

export function QualityChecksPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  return <QualityPanel ctx={ctx} getToken={getToken} />;
}
