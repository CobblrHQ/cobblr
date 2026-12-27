// Reading a page a person pasted, with a plain request: no browser, no script.
//
// Save from a link (#9880) fetches ONE page and reads what a page says about
// itself without running anything: its title, its designer, its license, its
// description, its pictures (the Open Graph and Twitter tags, schema.org
// JSON-LD, `<title>`, `<meta name=author>`), and the links it offers to files
// of the kinds a table keeps (an `<a href>`, or a file address written into
// the page's own data). A page that only fills itself in a browser says little
// here, and that is said in words (whyUnreadable) instead of guessed at.
//
// Pure: HTML in, facts out. The fetch, the policy and the saving are
// link-intake.ts. Nothing here makes a request.

import { lineMime, mimeMatches } from "./intake-mime.js";

export interface LinkedFile {
  url: string;
  filename: string;
  mime: string;
}

export interface PageFacts {
  /** The address the facts were read from (after redirects). */
  url: string;
  /** The host, without a leading www. */
  site: string;
  title: string | null;
  designer: string | null;
  license: string | null;
  description: string | null;
  images: string[];
  files: LinkedFile[];
}

const IMAGES_MAX = 8;
const FILES_MAX = 20;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#x2F": "/" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (NAMED[e] !== undefined) return NAMED[e]!;
    const code = e[0] === "#" ? (e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : NaN;
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
  });
}

const tidy = (v: unknown, max = 500): string | null => {
  if (typeof v !== "string") return null;
  const t = decodeEntities(v).replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
};

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

/** Every `<meta>` of the page as (key, content), the key being its property,
 *  name or itemprop, lower-cased. */
function metas(html: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.property ?? a.name ?? a.itemprop ?? "").toLowerCase();
    if (key && a.content !== undefined) out.push([key, a.content]);
  }
  return out;
}

/** The objects of every JSON-LD block, @graph flattened. Bad JSON is skipped:
 *  a page's markup is not ours to fix. */
function jsonLd(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const push = (v: unknown): void => {
    if (Array.isArray(v)) return void v.forEach(push);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    out.push(o);
    if (o["@graph"]) push(o["@graph"]);
  };
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      push(JSON.parse(m[1]!));
    } catch {
      /* not JSON: skip */
    }
  }
  return out;
}

const TYPES_OF_A_THING = /^(creativework|3dmodel|product|softwareapplication|article|digitaldocument|dataset|howto|visualartwork|imageobject)$/i;

function ldThing(blocks: Array<Record<string, unknown>>): Record<string, unknown> | null {
  const typed = (o: Record<string, unknown>) => [o["@type"]].flat().some((t) => typeof t === "string" && TYPES_OF_A_THING.test(t));
  return blocks.find((o) => typed(o) && (o.name || o.headline)) ?? null;
}

function nameOf(v: unknown): string | null {
  if (typeof v === "string") return tidy(v, 200);
  if (Array.isArray(v)) return nameOf(v[0]);
  if (v && typeof v === "object") return nameOf((v as Record<string, unknown>).name);
  return null;
}

/** "https://creativecommons.org/licenses/by-nc/4.0/" → "CC BY-NC"; a short
 *  word a page already wrote ("CC BY 4.0") is kept; any other address is not a
 *  license name and is left out. */
export function licenseName(raw: string | null): string | null {
  if (!raw) return null;
  const cc = /creativecommons\.org\/licenses\/([a-z-]+)\//i.exec(raw);
  if (cc) return `CC ${cc[1]!.toUpperCase()}`;
  if (/creativecommons\.org\/(publicdomain\/zero|zero)/i.test(raw)) return "CC0";
  if (/^https?:\/\//i.test(raw)) return null;
  const t = raw.replace(/\s+/g, " ").trim();
  const m = /^CC[ -]?(BY(?:[- ](?:NC|SA|ND))*)(?:\s+\d(?:\.\d)?)?$/i.exec(t);
  if (m) return `CC ${m[1]!.toUpperCase().replace(/ /g, "-")}`;
  if (/^(cc0|public domain)$/i.test(t)) return t.toLowerCase() === "cc0" ? "CC0" : "Public domain";
  return t.length <= 80 ? t : null;
}

export function absolute(href: string, base: string): string | null {
  try {
    const u = new URL(decodeEntities(href).trim(), base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};
export { hostOf as siteOf };

/** The name of a page's site, to take off the end of its title ("Wall hook |
 *  Printables"): only ever the og:site_name the page itself gave. */
function withoutSite(title: string, site: string | null): string {
  if (!site) return title;
  const esc = site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return title.replace(new RegExp(`\\s*[|\\u2013\\u2014-]\\s*${esc}(?:\\.com)?\\s*$`, "i"), "").trim() || title;
}

const FILE_EXT = /\.(3mf|stl|step|stp|obj|gcode|zip|pdf)(?=$|[?#])/i;

/** The file addresses a page offers: `<a href>`, and any address written into
 *  the page's own data (a JSON payload escapes slashes as \u002F or \/). Only
 *  those whose path ends in a kind of file the table accepts. */
function offeredFiles(html: string, pageUrl: string, accept: readonly string[]): LinkedFile[] {
  const seen = new Set<string>();
  const out: LinkedFile[] = [];
  const consider = (raw: string): void => {
    const href = raw.replace(/\\u002f/gi, "/").replace(/\\\//g, "/").replace(/\\u0026/gi, "&");
    const url = absolute(href, pageUrl);
    if (!url || seen.has(url)) return;
    let path = "";
    try {
      path = new URL(url).pathname;
    } catch {
      return;
    }
    if (!FILE_EXT.test(path)) return;
    let decoded: string;
    try { decoded = decodeURIComponent(path.split("/").pop() || ""); } catch { return; }
    const filename = decoded.replace(/[\u0000-\u001f/\\]/g, "").slice(0, 200);
    if (!filename) return;
    const mime = filename.toLowerCase().endsWith(".zip") ? "application/zip" : filename.toLowerCase().endsWith(".pdf") ? "application/pdf" : lineMime({ filename });
    if (!mimeMatches(mime, accept)) return;
    seen.add(url);
    out.push({ url, filename, mime });
  };
  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = attrs(m[0]).href;
    if (href) consider(href);
  }
  for (const m of html.matchAll(/https?:(?:\\u002f|\\?\/){2}[^\s"'<>\\]+(?:\\u002f[^\s"'<>\\]+|\\\/[^\s"'<>\\]+|\/[^\s"'<>\\]+)*/gi)) consider(m[0]);
  return out.slice(0, FILES_MAX);
}

/** What the page says about itself. `accept` is the table's file kinds, which
 *  decides the files worth offering. */
export function readPageFacts(html: string, pageUrl: string, accept: readonly string[]): PageFacts {
  const m = metas(html);
  const all = (...keys: string[]): string[] => m.filter(([k]) => keys.includes(k)).map(([, v]) => v);
  const one = (...keys: string[]): string | null => tidy(all(...keys)[0]);
  const ld = ldThing(jsonLd(html));
  const siteName = one("og:site_name");
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const title = tidy(one("og:title", "twitter:title") ?? nameOf(ld?.name ?? ld?.headline) ?? titleTag, 200);
  const designer = nameOf(ld?.author ?? ld?.creator) ?? one("author", "article:author", "og:book:author", "profile:username");
  const license = licenseName(one("license", "dc.rights", "dcterms.license") ?? (typeof ld?.license === "string" ? ld.license : nameOf(ld?.license)) ?? null);
  const description = tidy(one("og:description", "description", "twitter:description") ?? nameOf(ld?.description), 4000);

  const images: string[] = [];
  const addImage = (v: unknown): void => {
    if (Array.isArray(v)) return void v.forEach(addImage);
    const raw = typeof v === "string" ? v : v && typeof v === "object" ? ((v as Record<string, unknown>).url ?? (v as Record<string, unknown>).contentUrl) : null;
    const url = typeof raw === "string" ? absolute(raw, pageUrl) : null;
    if (url && !images.includes(url) && images.length < IMAGES_MAX) images.push(url);
  };
  all("og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src").forEach(addImage);
  addImage(ld?.image);

  return {
    url: pageUrl,
    site: hostOf(pageUrl),
    title: title ? withoutSite(title, siteName) : null,
    designer,
    license,
    description,
    images,
    files: offeredFiles(html, pageUrl, accept),
  };
}

/** Why a request told us nothing, in words a person can act on; null when the
 *  answer was a page we can read. `requested` is the address asked for,
 *  `finalUrl` the one it ended at. */
export function whyUnreadable(r: { status: number; requested: string; finalUrl: string; headers: { get(name: string): string | null }; html: string }): string | null {
  const site = hostOf(r.finalUrl) || hostOf(r.requested);
  const challenge = r.headers.get("cf-mitigated") || /<title>\s*(just a moment|attention required|access denied|verify you are human)/i.test(r.html);
  if (r.status === 401) return `${site} asks for a sign-in before it shows this page.`;
  if (r.status === 403 || challenge) {
    return challenge
      ? `${site} answers a plain request with a check meant for a browser, so it cannot be read from here.`
      : `${site} refused the request (it may need a sign-in).`;
  }
  if (r.status === 404 || r.status === 410) return "There is no page at that address.";
  if (r.status === 429) return `${site} says too many requests were made; try again in a while.`;
  if (r.status >= 500) return `${site} is not answering right now (HTTP ${r.status}).`;
  if (r.status >= 400) return `${site} would not give that page (HTTP ${r.status}).`;
  try {
    const asked = new URL(r.requested);
    const landed = new URL(r.finalUrl);
    if (asked.pathname !== landed.pathname && /(^|\/)(log-?in|sign-?in|sign-?up|register|auth|sso)(\/|$|\.)/i.test(landed.pathname)) return `${site} sends this page to its sign-in, so it only shows to someone signed in.`;
  } catch {
    /* an address that does not parse is not a sign-in page */
  }
  if (!/<title\b[^>]*>\s*\S/i.test(r.html) && !/<meta\b[^>]*og:title/i.test(r.html)) {
    return /<noscript\b|enable javascript|requires javascript/i.test(r.html)
      ? `${site} fills this page in only inside a browser, so there is nothing to read from here.`
      : "That page has no title or description to read.";
  }
  return null;
}
