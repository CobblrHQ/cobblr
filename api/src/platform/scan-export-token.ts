// Verify a scan-export photo token: { orgId, fileId } for the ONE file it was
// minted for, or null. Byte-compatible mirror of modules/core-scan/src/services/
// export-token.ts `verifyExportToken` (same payload shape, same HMAC over
// JWT_SECRET); keep the two in lockstep. A token that names no file is refused.

import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../env.js";

export function verifyScanExportToken(token: string): { orgId: string; fileId: string } | null {
  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const expected = createHmac("sha256", env.JWT_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(token.slice(dot + 1));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    // b64-lenient-ok: the signature was checked over the payload string as given, so only its one spelling reaches here.
    const { o, f, e } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { o?: unknown; f?: unknown; e?: unknown };
    if (typeof o !== "string" || typeof f !== "string" || typeof e !== "number" || Date.now() > e) return null;
    return { orgId: o, fileId: f };
  } catch {
    return null;
  }
}
