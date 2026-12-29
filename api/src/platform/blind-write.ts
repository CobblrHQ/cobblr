// The write side of a field's read scope (#7921 class 1): a person never
// changes a field hidden from them (@cobblr/platform-contract/blind-write).
//
// Called where a module's or an instance's save is caught with the record as
// it was (history-http.ts capture, for an update; observeModuleHistory, for a
// create, against an empty record), so every write door a kind declares is
// held by the one check, whoever wrote the route. The hidden set is the read
// side's own: the workspace's and the manifests' scopes this person lacks
// (field-scope-projection.ts), and the kind's own (entities.ts).
import type { Request, Response } from "express";
import { BLIND_WRITE_REFUSAL, blindWrites } from "@cobblr/platform-contract/blind-write";
import { hiddenFieldsFor } from "./field-scope-projection.js";
import { hiddenFieldsFor as hiddenKindFields } from "./entities.js";

/** When this request's body would change a field hidden from its writer,
 *  answer 403 field_not_writable, naming the field without its value;
 *  true when it did. `current` is the record now ({} for a create);
 *  `asMetadata` reads the body as the record's custom-field bag. */
export async function refuseBlindWrite(req: Request, res: Response, orgId: string, kind: string, current: Record<string, unknown>, opts: { asMetadata?: boolean } = {}): Promise<boolean> {
  const raw = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
  // A record's `/metadata` sub-route merges a bare custom-field bag: judged as the record's metadata.
  const body = raw && opts.asMetadata ? { metadata: raw } : raw;
  const userId = req.session?.id;
  const role = req.tenant?.role;
  if (!body || !userId || !role) return false;
  const hidden = await hiddenFieldsFor(orgId, userId, role);
  for (const field of await hiddenKindFields(orgId, kind, { userId, role })) hidden.add(field);
  const field = blindWrites(current, body, hidden)[0];
  if (!field) return false;
  res.status(403).json({ error: { code: "field_not_writable", message: kind === "customer-material:receipt" ? `"${field}" is hidden from you, so it cannot be written.` : BLIND_WRITE_REFUSAL } });
  return true;
}
