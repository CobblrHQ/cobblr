// A link a person types, read the way they mean it (#4115).
//
// On a phone nobody types "https://": a part's Supplier URL typed as
// "supplier.example/hinges" was refused as "Not saved". Something that looks
// like a web address is taken as https://; a web link with its scheme is kept;
// any other scheme (javascript:, data:, file:, mailto:) is refused plainly,
// never given an https:// in front; and words that are not a link are said to
// be one, so nothing is guessed at in silence. A device on the home network
// ("homeassistant.local:8123", "192.168.1.20") is asked for its scheme instead:
// most of them answer only http://, so an https:// guess would save a link that
// never opens (#9708).

export type TypedLink =
  | { ok: true; url: string | null }
  | { ok: false; reason: string };

export const NOT_A_WEB_LINK = "Only a web link can be saved here (one that starts https:// or http://).";
export const NOT_A_LINK = "This is not a link. A link looks like supplier.example/page.";
export const LOCAL_NEEDS_SCHEME = "Type http:// or https:// in front of a local address. Most devices on a home network use http://.";

// A scheme is letters before a colon that is not a port: "javascript:", "data:", never "localhost:8080".
const SCHEME = /^([a-z][a-z0-9+.-]*):(?!\d)/i;
const LOCAL = /^(?:localhost|[^/?#:]+\.(?:local|lan|home\.arpa|internal)|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]|$)/i;
const HOST = /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]\S*)?$/i;

/** An address on the home network, typed without its scheme: localhost, a
 *  .local, .lan, .home.arpa or .internal name, or an IPv4 number. The one rule
 *  both a link field and a server address read it by (#9708, #9792). */
export function isHomeNetworkAddress(typed: string): boolean {
  return LOCAL.test(typed.trim());
}

function web(text: string): string | null {
  try {
    const u = new URL(text);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/** What a typed link saves as: the web address, null for nothing, or why it cannot be saved. */
export function readTypedLink(typed: string): TypedLink {
  const t = typed.trim();
  if (!t) return { ok: true, url: null };
  const scheme = SCHEME.exec(t)?.[1]?.toLowerCase();
  if (scheme && !scheme.includes(".")) {
    if (scheme !== "http" && scheme !== "https") return { ok: false, reason: NOT_A_WEB_LINK };
    const url = web(t);
    return url ? { ok: true, url } : { ok: false, reason: NOT_A_LINK };
  }
  if (/\s/.test(t) || !HOST.test(t)) return { ok: false, reason: NOT_A_LINK };
  if (isHomeNetworkAddress(t)) return { ok: false, reason: LOCAL_NEEDS_SCHEME };
  const url = web(`https://${t}`);
  return url ? { ok: true, url } : { ok: false, reason: NOT_A_LINK };
}

export const NOT_AN_ADDRESS = "This is not a server address. One looks like printer.local or 192.168.1.50:7125.";
export const NOT_A_SERVER_SCHEME = "A server address starts http://, https:// or the device's own scheme, like cobblr-edge://.";
const SCRIPT_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob", "about"]);

/** What a server address a person typed saves as (#9792). A connection form
 *  is typed from a device's own screen ("printer.local", "192.168.1.50:7125"),
 *  so a home-network address gets the http:// those devices answer and any
 *  other bare host gets https://; an address with its own scheme:// is kept
 *  as typed, so cobblr-edge:// and a device's own scheme pass; a script or
 *  data scheme and words are refused plainly. The connection's own test and
 *  the server stay the last word. */
export function readServerAddress(typed: string): TypedLink {
  const t = typed.trim();
  if (!t) return { ok: true, url: null };
  if (/\s/.test(t)) return { ok: false, reason: NOT_AN_ADDRESS };
  const scheme = SCHEME.exec(t)?.[1]?.toLowerCase();
  if (scheme && !scheme.includes(".")) {
    if (SCRIPT_SCHEMES.has(scheme) || !t.slice(scheme.length + 1).startsWith("//")) return { ok: false, reason: NOT_A_SERVER_SCHEME };
    try {
      new URL(t);
    } catch {
      return { ok: false, reason: NOT_AN_ADDRESS };
    }
    return { ok: true, url: t };
  }
  if (!HOST.test(t)) return { ok: false, reason: NOT_AN_ADDRESS };
  return { ok: true, url: `${isHomeNetworkAddress(t) ? "http" : "https"}://${t}` };
}

/** The server address a form saves, read as readServerAddress reads it; a
 *  refused one throws its sentence, which the form's save shows. */
export function serverAddressToSave(typed: string): string {
  const read = readServerAddress(typed);
  if (!read.ok) throw new Error(read.reason);
  return read.url ?? "";
}
