import { BuildsApi, PartRevisionsPanel as Panel } from "@cobblr/builds/ui";
import { getToken } from "../../lib/api";
import type { EntityDetailPanelCtx } from "@cobblr/platform-web";
export function PartRevisionsPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  return <Panel ctx={ctx} api={new BuildsApi(ctx.slug, getToken)} />;
}
