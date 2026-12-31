// An item or a record is open with empty product fields: ask for them, and say
// once whether an AI would fill more. The server decides both (core-scan
// product-facts); a host without the call asks nothing.

import { productName } from "./product-name";
import { useQuery } from "@tanstack/react-query";
import { factScopeOf, type ScopedFieldDef } from "@cobblr/platform-contract/fact-scope";
import type { RecordMissingDetails } from "@cobblr/platform-contract/missing-details";
import { Link as RouterLink } from "react-router-dom";
import { useOptionalPlatformWeb } from "./context";

const isBlank = (v: unknown) => v === null || v === undefined || v === "";

/** Whether a field about the product is still empty. */
export function hasEmptyProductField(fields: readonly ScopedFieldDef[], values: Readonly<Record<string, unknown>>): boolean {
  return fields.some((f) => !f.field_role && isBlank(values[f.name]) && factScopeOf(f) === "model");
}

/** A record's look-up takes a few seconds, and its answer is an offer the page
 *  has to ask for: asked again this often, this many times. */
const ASK_AGAIN_MS = 8_000;
const ASK_AGAIN_TIMES = 5;

export function useProductFacts(
  what: { item_id: string } | { record_id: string; kind?: string },
  enabled: boolean,
): { looking: boolean; connectAi: boolean; offer: RecordMissingDetails | null } {
  // A card drawn on its own, without a host, asks nothing.
  const host = useOptionalPlatformWeb();
  const ask = host?.api.productFactsOpened;
  const id = "item_id" in what ? what.item_id : what.record_id;
  const q = useQuery({
    queryKey: ["product-facts-opened", host?.orgSlug, id],
    queryFn: () => ask!(host!.orgSlug, what),
    enabled: enabled && !!ask,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (query) => ("record_id" in what && query.state.data?.looking && query.state.dataUpdateCount <= ASK_AGAIN_TIMES ? ASK_AGAIN_MS : false),
  });
  // Turned off again (the last field was filled): what it said before is old.
  return { looking: !!q.data?.looking, connectAi: !!q.data?.connect_ai, offer: (enabled && q.data?.offer) || null };
}

/** Said once for the record, to people who can connect one (the server says
 *  who). */
export function ConnectAiFillsMore() {
  return (
    <p className="text-xs text-muted dark:text-slate-400" data-testid="connect-ai-fills-more">
      Some fields are still empty. With an AI connected, {productName()} can fill more of them.{" "}
      <RouterLink to="/configuration/ai" className="text-accent hover:underline">
        Connect AI
      </RouterLink>
    </p>
  );
}
