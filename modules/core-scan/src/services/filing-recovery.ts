import { createHash } from "node:crypto";
import { answerEndsTheWrite } from "@cobblr/platform-contract/write-answers";
import { apiFetch } from "@cobblr/platform-contract/self-api";
import { platform, type ResolvedEntity } from "@cobblr/platform-contract";

export interface FilingRequest {
  destination: string;
  key: string;
  attempt: number;
  body?: string;
}

export function filingRequest(scanId: string, destination: string, previous?: FilingRequest): FilingRequest {
  if (previous?.destination === destination) return { ...previous };
  return { destination, key: `scan:${scanId}:${createHash("sha256").update(destination).digest("hex").slice(0, 24)}`, attempt: previous ? previous.attempt + 1 : 0 };
}

export async function interruptedRecord(orgId: string, kind: string, scanId: string, after: string): Promise<ResolvedEntity | null> {
  if (!Number.isFinite(Date.parse(after))) throw new Error("The interrupted filing has no valid claim time. Check its list before filing again.");
  for (let offset = 0; ; ) {
    const page = await platform().entities.list(orgId, kind, {
      filter: { scan_id: scanId }, include_retired: true, limit: 200, offset,
      where: [{ col: "created_at", op: ">=", value: after }],
    });
    if (page.failed || page.unlisted) throw new Error("The interrupted filing's list could not be checked. Try again before filing it again.");
    for (const record of page.items) {
      const metadata = record.fields.metadata as Record<string, unknown> | undefined;
      const created = record.fields.created_at;
      const timeApplied = !page.unapplied?.some((p) => p.col === "created_at");
      const timeMatches = (typeof created === "string" || created instanceof Date) ? new Date(created).getTime() >= Date.parse(after) : timeApplied;
      if (metadata?.scan_id === scanId && timeMatches) return record;
    }
    offset += page.items.length;
    if (page.unapplied?.some((p) => p.col === "created_at")) throw new Error("This list cannot check when the record was made. Check the list before filing again.");
    if (page.total !== undefined ? offset >= page.total : page.items.length < 200) return null;
    if (!page.items.length) throw new Error("The interrupted filing's list could not be read completely. Try again.");
  }
}

export async function sendFilingRequest(request: FilingRequest, url: string, token: string, body: Record<string, unknown>, save: () => Promise<unknown>): Promise<Response> {
  request.body ??= JSON.stringify(body);
  await save();
  const response = await apiFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": `${request.key}:${request.attempt}` },
    body: request.body,
  });
  if (response.status >= 400 && response.status < 500) {
    const code = ((await response.clone().json().catch(() => null)) as { error?: { code?: string } } | null)?.error?.code;
    if (answerEndsTheWrite(response.status, code, response.headers.has("Retry-After")) && code !== "request_already_done") {
      request.attempt++;
      delete request.body;
      await save();
    }
  }
  return response;
}
