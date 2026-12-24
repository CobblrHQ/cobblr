// Is this address on the person's own network, and so out of reach of a
// hosted Cobblr without a bridge?
//
// Every form that takes a device's address asks this: Part-DB, Homebox, a sync
// connection, a print manager, a network printer, a machine's own controller.
// Before this lived here, two forms had their own copy of the rule and the
// rest had none, so typing 192.168.1.50 into Part-DB did nothing until the
// import failed with a raw "fetch failed" (#3904). The copies also disagreed
// with the kernel: neither knew the tailnet range (100.64/10), which the
// hosted egress guard blocks.
//
// Built on `isPrivateIp`, the one rule the egress guard uses, so "the form
// says it needs a bridge" and "the server refuses to fetch it directly" can
// never disagree about an IP. Pure, for the browser and the api alike.

import { ipFamily, isPrivateIp } from "@cobblr/platform-contract/private-ip";

/** Where an address points, as far as its text can tell. */
export type AddressReach =
  | { kind: "empty" }
  /** On the person's own network: a private or tailnet IP, a loopback, a
   *  `.local` name, or a bare machine name with no dots. */
  | { kind: "home"; host: string; why: "private-ip" | "local-name" | "machine-name" }
  /** A public name or IP the internet can reach. */
  | { kind: "public"; host: string };

/** Suffixes that only ever resolve inside a home or office network. */
const LOCAL_SUFFIXES = [".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain", ".localhost"];

function hostOf(raw: string): string {
  const text = raw.trim();
  let host = text;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`).hostname;
  } catch {
    host = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/:?#]/)[0] ?? "";
  }
  return host.replace(/^\[|\]$/g, "").toLowerCase();
}

/** What an address the person typed points at. Tolerates a missing scheme,
 *  a port and a path: `192.168.1.50:8080/partdb` is a home address. */
export function addressReach(raw: string): AddressReach {
  if (!raw.trim()) return { kind: "empty" };
  const host = hostOf(raw);
  if (!host) return { kind: "empty" };
  if (ipFamily(host) !== 0) return isPrivateIp(host) ? { kind: "home", host, why: "private-ip" } : { kind: "public", host };
  if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return { kind: "home", host, why: "local-name" };
  if (!host.includes(".")) return { kind: "home", host, why: "machine-name" };
  return { kind: "public", host };
}

/** Does reaching this address from THIS Cobblr need a bridge on the person's
 *  network? Only a hosted Cobblr needs one: a self-hosted box usually sits on
 *  the same network as the device and reaches it directly. */
export function needsBridge(raw: string, opts: { hosted: boolean }): boolean {
  return opts.hosted && addressReach(raw).kind === "home";
}

// ── an address that means the app itself ───────────────────────────────────
//
// `localhost` is what works in the person's browser, so it is what they type
// for an OctoPrint, a Spoolman or an Ollama on the same server. From inside the
// app's container it is the container, and nothing answers there: the printer
// form said "loopback host is not allowed" and the AI form "could not answer.
// Try again" (#10076, #10077). One rule and one sentence, for the form that
// takes the address and the server that refuses it.

/** Does this address name whatever machine asks, rather than another one? */
export function isOwnAddress(raw: string): boolean {
  const host = hostOf(raw);
  return host === "localhost" || host === "ip6-localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || (ipFamily(host) === 4 && host.startsWith("127."));
}

/** The address a person would type instead: theirs, with a LAN address in it. */
function likeThis(raw: string): string {
  const text = raw.trim();
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    return `${u.protocol}//192.168.1.50${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "http://192.168.1.50";
  }
}

/** What to do about an own address, for the form and for the refusal. */
export function ownAddressSentence(raw: string): string {
  return `localhost here is the container this app runs in, not your server. Use your server's address on your network, such as ${likeThis(raw)}.`;
}

/** Why a server at this address did not answer, from the error a fetch threw:
 *  the address is the app's own, its name is not known here, or nothing
 *  listens there. `what` names the server ("Spoolman"). */
export function whyNoAnswer(raw: string, err: unknown, what: string): string {
  if (isOwnAddress(raw)) return ownAddressSentence(raw);
  const said = [err, (err as { cause?: unknown } | null)?.cause].map((e) => (e && typeof e === "object" ? `${(e as { code?: unknown }).code ?? ""} ${(e as { message?: unknown }).message ?? ""}` : String(e ?? ""))).join(" ");
  if (/egress: .*(private|internal|blocked|loopback)/i.test(said)) {
    return `${raw.trim()} is on a private network, which the server is not allowed to reach. Use an address that is reachable from the internet.`;
  }
  const host = hostOf(raw);
  if (/ENOTFOUND|EAI_AGAIN|cannot resolve|does not resolve/i.test(said)) {
    return `The name ${host} is not known where this app runs${host.endsWith(".local") ? " (a container usually cannot look up a .local name)" : ""}. Use the address in numbers, such as ${likeThis(raw)}.`;
  }
  return `${what} did not answer at ${raw.trim()}. Check that it is running, that the address and port are right, and that it accepts connections from other computers.`;
}
