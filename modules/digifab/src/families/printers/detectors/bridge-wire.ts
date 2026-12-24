// An outside detector on the owner's own network, asked through their bridge the way a printer is.
//
// The bridge sits on the detector's network and already takes the printer's pictures, so the hosted server
// never touches the private address. The connection's own `ctx.fetch` is the one way there (the platform
// holds the call to the connection's address and gives the bridge's answer back); this adds what a detector
// call needs on top of it, and nothing that lets a request choose a destination: the address is the
// connection's, the paths are the detector manifest's, a picture and an answer have a size, a call has a time,
// and the bridge refuses a redirect to anywhere else.

import { isPrivateIp } from "../../../drivers/ssrf.js";
import type { AdapterFetch } from "@cobblr/platform-contract/services";
import type { DetectorWire } from "./types.js";

/** The biggest picture sent to a detector. A camera still is well under this; PrintGuard itself takes 32 MB. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** The biggest answer read back. A verdict or a version is a few hundred bytes. */
export const MAX_ANSWER_BYTES = 256 * 1024;
const METHODS = ["GET", "POST", "PUT", "PATCH"] as const;

/** Whether an address is on a private network: the only addresses a bridge is asked to reach. A public address
 *  stays as it is, asked directly. A name nobody can look up on the internet (a bare host name, .local, .lan) counts. */
export function isPrivateAddress(address: string): boolean {
  let host: string;
  try {
    host = new URL(address).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (/^[\d.]+$/.test(host) || host.includes(":")) return isPrivateIp(host);
  if (host === "localhost" || !host.includes(".")) return true;
  return /\.(local|lan|home|internal|localdomain|home\.arpa)$/.test(host);
}

/** Whether the connection says it is reached through a bridge. */
export function viaBridge(config: Record<string, string> | undefined): boolean {
  return (config?.transit ?? "").trim().startsWith("bridge");
}

/** The wire for a connection, or undefined to ask directly (the machine guard, as before). A bridge is used
 *  only when the connection says so AND the address is a private one. */
export function detectorWireFor(config: Record<string, string> | undefined, baseUrl: string, hop: AdapterFetch | undefined): DetectorWire | undefined {
  if (!hop || !viaBridge(config) || !isPrivateAddress(baseUrl)) return undefined;
  return async (req) => {
    const method = req.method.toUpperCase();
    if (!(METHODS as readonly string[]).includes(method)) throw new Error(`a detector is not asked with ${method}`);
    if (!req.path.startsWith("/") || req.path.includes("..") || /[\r\n]/.test(req.path)) throw new Error("a detector path is under its own address");
    if (req.body && req.body.bytes.length > MAX_FRAME_BYTES) throw new Error("the picture is too big to send to the detector");
    const json = req.body?.contentType === "application/json";
    const res = await hop({
      method: method as "GET" | "POST" | "PUT" | "PATCH",
      path: req.path,
      headers: { ...req.headers, ...(req.body ? { "content-type": req.body.contentType } : {}) },
      timeoutMs: Math.min(req.timeoutMs, 30_000),
      ...(req.body ? (json ? { body: JSON.parse(new TextDecoder().decode(req.body.bytes)) as unknown } : { raw: req.body.bytes }) : {}),
    });
    if (res.bytes.length > MAX_ANSWER_BYTES) throw new Error("the detector's answer is too big to be one");
    return { status: res.status, json: res.json };
  };
}
