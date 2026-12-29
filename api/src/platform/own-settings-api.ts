import type { Request } from "express";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import type { OwnerSettingInput } from "./person-setting-steps.js";

/** Bound only after the person door passed, for this answer's lifetime. */
export function ownSettingsApi(req: Request): OwnerSettingInput["call"] {
  return async (method, path, body) => {
    if (!(await isAPersonsOwnAnswer(req))) return { ok: false, body: {} };
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    if (req.headers.cookie) headers.cookie = req.headers.cookie;
    const got = await apiFetch(`${selfOrigin()}/api/v1${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { ok: got.ok, body: await got.json().catch(() => ({})) as Record<string, unknown> };
  };
}
