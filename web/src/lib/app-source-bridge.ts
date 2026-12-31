// The Tier B half of the declared app sources: how the sandboxed code of a
// `custom` block reads them. The Player (never the code) holds the app token;
// it reads a source by name with that token, shapes the answer the way the
// source's block does, and hands back data. The typed methods the code calls
// (`cobblr.floor()`, `cobblr.activity()`) are made from the sources list, so a
// source a module declares later gains its method with no change here.

import { bindAppSource, type AppSourceListing } from "@cobblr/platform-contract/app-sources";
import { PICTURE_ALONE_MAX_AGE_SEC, type PrinterPicture } from "@cobblr/platform-contract/printer-picture";
import { shapeSource, sourceRefusal } from "./app-sources";
import { noPrinterPicture, readPictureAnswer } from "./printer-picture";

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
        ? // Alone, a picture can't say how old it is, so an old one is not handed over; with its details any age is.
          `c.${s.method}=function(a,o){var d=!!(o&&o.details);return c.source("${s.source}",a).then(function(r){if(d)return r;return r&&r.dataUrl&&!(r.age_sec>${PICTURE_ALONE_MAX_AGE_SEC})?r.dataUrl:null;},function(e){return d?{dataUrl:null,taken_at:null,age_sec:null,live:false,reason:e&&e.code==="no-access"?"no_access":"unavailable",message:(e&&e.message)||""}:null;});};`
        : `c.${s.method}=function(a){return c.source("${s.source}",a);};`,
    );
  }
  return lines.length ? `<script>(function(){var c=window.cobblr;${lines.join("")}})();</script>` : "";
}

async function dataUrlOf(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let raw = "";
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(raw)}`;
}

/** One read of a declared source for a sandboxed app: the source's route, as the viewer, GET only. */
export async function readSourceForApp(opts: {
  slug: string;
  /** Left out when `doFetch` signs the request itself. */
  token?: string;
  sources: readonly AppSourceListing[];
  name: string;
  args: Record<string, unknown> | null | undefined;
  doFetch?: (url: string, init?: RequestInit) => Promise<Response>;
}): Promise<SourceReply> {
  const source = opts.sources.find((s) => s.source === opts.name);
  if (!source) return { ok: false, error: `This workspace does not offer "${opts.name}" to apps.`, code: "unknown_source" };
  const bound = bindAppSource(source, opts.args);
  if (!bound.ok) return { ok: false, error: `${source.label}: ${bound.error}.`, code: "bad_request" };
  const doFetch = opts.doFetch ?? fetch;
  const res = await doFetch(`/api/v1/orgs/${opts.slug}${bound.path}${bound.query}`, { ...(opts.token ? { headers: { authorization: `Bearer ${opts.token}` } } : {}), cache: "no-store" });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const refused = sourceRefusal(source.label, res.status, body);
    return { ok: false, error: refused.message, code: refused.kind };
  }
  if (source.returns === "image") {
    const got = await readPictureAnswer(res);
    if (!got.blob) return { ok: true, data: noPrinterPicture(got.reason) };
    if (got.blob.size > MAX_PICTURE_BYTES) return { ok: false, error: "That picture is too large to show.", code: "unavailable" };
    const picture: PrinterPicture = { dataUrl: await dataUrlOf(got.blob), taken_at: got.taken_at, age_sec: got.age_sec, live: got.live, reason: null, message: null };
    return { ok: true, data: picture };
  }
  const body = await res.json().catch(() => null);
  return { ok: true, data: shapeSource(source.block?.renderer, body, opts.args ?? {}) };
}
