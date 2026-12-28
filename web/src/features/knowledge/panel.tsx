// Knowledge's panel on any record, given this app's sign-in.
import { DocumentsPanel } from "@cobblr/knowledge/ui";
import type { EntityDetailPanelCtx } from "../../panels/types";
import { getToken } from "../../lib/api";

export function KnowledgeDocumentsPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  return <DocumentsPanel ctx={ctx} getToken={getToken} />;
}
