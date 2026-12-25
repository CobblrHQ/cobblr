import type { UploadMiddleware, UploadOptions, UploadRefusal, UploadSizeRow } from "./upload.js";

export interface RequestGuardCtx { ip: string; path: string; method: string; userId?: string }
export type RequestGuard = (
  ctx: RequestGuardCtx,
) => Promise<{ allow: boolean; retryAfterSec?: number; reason?: string }>;
/** A delivery to a global, unauthenticated webhook endpoint
 *  (/api/v1/hooks/:id). `rawBody` is the exact transmitted bytes, captured so a
 *  handler can verify a provider signature (Stripe, GitHub, …) against them.
 *  `method` is "POST" for webhooks/interactivity or "GET" for OAuth callbacks. */
export interface PublicWebhookRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  rawBody?: string;
  query: Record<string, unknown>;
}
/** `stream`: answer message by message instead of with `body`, over a
 *  server-sent event stream. A message for a caller that has gone is dropped;
 *  the answer ends when the promise does. */
export interface PublicWebhookResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  stream?: (send: (message: unknown) => void) => Promise<void>;
}
export interface PublicWebhookHandler {
  /** URL segment under /api/v1/hooks/, e.g. "stripe-billing". Last
   *  registration for an id wins. */
  id: string;
  /** Return `headers` + a 3xx `status` with a `Location` header to issue a
   *  redirect (an OAuth "Add to X" callback) instead of a JSON body. */
  handle: (
    req: PublicWebhookRequest,
  ) => Promise<PublicWebhookResponse>;
}
export interface PlatformHttp {
  /** A save over a field changed since its form opened is refused (#7925,
   *  edited-from.ts): every kind's own update route is judged by the kernel;
   *  a route the kind registry does not map (a line inside an order) calls
   *  this with the record as it is now, by the names its body uses. True when
   *  it answered the request (409, nothing written). */
  refuseStaleEdit(req: unknown, res: unknown, recordId: string, current: Record<string, unknown>): Promise<boolean>;
  /** The same judgement for a save that arrives as an action's args (#9446):
   *  `editedFrom` is the args' `edited_from` (EDITED_FROM_ARG), what the
   *  form's fields were when it opened; `current` the record now and `next`
   *  what this save writes, by the same names. `fromPage` is the action's
   *  ctx.fromPage: a page's form save with no `edited_from` is a page older
   *  than the app, refused (#9448). The sentence a refused save answers
   *  (nothing written; its code from staleRefusalCode), or null. */
  staleSaveRefusal(orgId: string, recordId: string, editedFrom: unknown, current: Record<string, unknown>, next: Record<string, unknown>, fromPage?: boolean): Promise<string | null>;
  /** Hosted overlay registers a request guard (rate-limit / abuse). */
  registerRequestGuard(g: RequestGuard): void;
  /** Register a global, UNAUTHENTICATED webhook endpoint mounted at
   *  /api/v1/hooks/:id. For ACCOUNT-LEVEL provider webhooks (Stripe billing,
   *  GitHub app, …) that are NOT tenant-scoped — distinct from
   *  integrations.registerInboundHandler, which is the per-workspace,
   *  token-in-URL inbound receiver. The handler verifies its own signature and
   *  resolves any tenant from the payload; the platform mounts it before auth
   *  and captures rawBody for signature checks. Open core mounts the dispatch
   *  route regardless, 404-ing unregistered ids. */
  registerWebhook(h: PublicWebhookHandler): void;
  /** The one upload door (./upload): a multipart middleware for one file,
   *  streamed to a temporary file on disk and hashed as it arrives (read it
   *  with `uploadedFile(req)`), its limit by its kind unless the route sets
   *  one. A refusal (too large, too many files, the wrong field) answers
   *  413/400 with its code, the file's size and the limit, never a 500, and
   *  writes one log line of the facts. Every multer route goes through here
   *  (lint:uploads-through-one-door). */
  upload(opts: UploadOptions): UploadMiddleware;
  /** The size row a file falls in on this deployment (its design-file limit
   *  is a per-deployment setting): for a route judging files it unpacks
   *  itself, a zip's entries. */
  uploadSizeFor(filename: string, mimeType: string | null): UploadSizeRow;
  /** A route refusing an upload itself, after the door let it in (a full
   *  workspace, a type it does not take): the same log line as the door's
   *  own refusals. Never the file's name or bytes. */
  uploadRefused(req: unknown, refusal: UploadRefusal): void;
}
