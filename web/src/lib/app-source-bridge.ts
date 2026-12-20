// The Tier B half of the declared app sources: how the sandboxed code of a
// `custom` block reads them. The Player (never the code) holds the app token;
// it reads a source by name with that token, shapes the answer the way the
// source's block does, and hands back data. The typed methods the code calls
// (`cobblr.floor()`, `cobblr.activity()`) are made from the sources list, so a
// source a module declares later gains its method with no change here.

import { bindAppSource, type AppSourceListing } from "@cobblr/platform-contract/app-sources";
import { shapeSource, sourceRefusal } from "./app-sources";

const MAX_PICTURE_BYTES = 8_000_000;

export type SourceReply = { ok: true; data: unknown } | { ok: false; error: string; code: string };

/** The script that adds a method per declared source to `window.cobblr`. Names are
 *  pinned to the contract's pattern before they reach the page, so a hostile
 *  listing cannot write script. */
export function sourceMethodsScript(sources: readonly Pick<AppSourceListing, "source" | "method" | "returns">[]): string {
  const lines: string[] = [];
  for (const s of sources) {
    if (!s.method || !/^[a-z][A-Za-z0-9]*$/.test(s.method) || !/^[a-z0-9][a-z0-9_-]*:[a-z][a-z0-9-]*$/.test(s.source)) continue;
    lines.push(
      s.returns === "image"
        ? `c.${s.method}=function(a){return c.source("${s.source}",a).then(function(r){return (r&&r.dataUrl)||null;},function(){return null;});};`
        : `c.${s.method}=function(a){return c.source("${s.source}",a);};`,
    );
  }
  return lines.length ? `<script>(function(){var c=window.cobblr;${lines.join("")}})();</script>` : "";
}

async function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error("read failed"));
    fr.readAsDataURL(blob);
  });
}

/** One read of a declared source for a sandboxed app: the source's route, as the viewer, GET only. */
export async function readSourceForApp(opts: {
  slug: string;
  token: string;
  sources: readonly AppSourceListing[];
  name: string;
  args: Record<string, unknown> | null | undefined;
  doFetch?: typeof fetch;
}): Promise<SourceReply> {
  const source = opts.sources.find((s) => s.source === opts.name);
  if (!source) return { ok: false, error: `This workspace does not offer "${opts.name}" to apps.`, code: "unknown_source" };
  const bound = bindAppSource(source, opts.args);
  if (!bound.ok) return { ok: false, error: `${source.label}: ${bound.error}.`, code: "bad_request" };
  const doFetch = opts.doFetch ?? fetch;
  const res = await doFetch(`/api/v1/orgs/${opts.slug}${bound.path}${bound.query}`, { headers: { authorization: `Bearer ${opts.token}` }, cache: "no-store" });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const refused = sourceRefusal(source.label, res.status, body);
    return { ok: false, error: refused.message, code: refused.kind };
  }
  if (source.returns === "image") {
    const blob = await res.blob();
    if (blob.size > MAX_PICTURE_BYTES || !/^image\//.test(blob.type)) return { ok: false, error: "That is not a picture.", code: "unavailable" };
    return { ok: true, data: { dataUrl: await dataUrlOf(blob) } };
  }
  const body = await res.json().catch(() => null);
  return { ok: true, data: shapeSource(source.block?.renderer, body, opts.args ?? {}) };
}
