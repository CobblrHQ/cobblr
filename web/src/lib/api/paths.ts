// Address builders: they return a string, not a promise, so they stay out of the areas that load apart from the
// first screen (lib/api-lazy-areas.ts, lib/lazy-api.ts).
export const pathsApi = {
  // IDEMPOTENT: image_path is stored as a FULL raw URL (uploads + web-image
  // enrich both do `fileRawUrl(id)`), so a caller that wraps an already-resolved
  // path/URL again must NOT double it (that yields `.../files//api/.../raw/raw`
  // → 404 → retry → modal flicker). A bare file id is wrapped; a full path or
  // external URL passes straight through.
  fileRawUrl: (slug: string, id: string, variant?: "medium" | "thumb" | "original") =>
    /^(https?:\/\/|\/)/.test(id)
      ? id
      : `/api/v1/orgs/${slug}/modules/core-files/files/${id}/raw${variant ? `?variant=${variant}` : ""}`,
  documentThumbPath: (slug: string, doc: { connection_id: string; ref: string }) =>
    `/orgs/${slug}/modules/core-documents/thumb?connection_id=${encodeURIComponent(doc.connection_id)}&ref=${encodeURIComponent(doc.ref)}`,
  digifabTimelapseFramePath: (slug: string, id: string, frameId: string) => `/orgs/${slug}/modules/digifab/timelapse/${id}/frames/${frameId}/raw`,
  digifabTimelapseThumbPath: (slug: string, id: string) => `/orgs/${slug}/modules/digifab/timelapse/${id}/thumb`,
  digifabTimelapseVideoPath: (slug: string, id: string) => `/orgs/${slug}/modules/digifab/timelapse/${id}/video`,
  digifabSnapshotPath: (slug: string, connectionId: string, deviceId: string) =>
    `/orgs/${slug}/modules/digifab/fleet/${connectionId}/${encodeURIComponent(deviceId)}/snapshot`,
  // NB: a PATH (no /api/v1) — fetchAuthBlobUrl prepends /api/v1. Including it here
  // double-prefixed the URL → /api/v1/api/v1/… → 404 (the "camera not reachable" bug).
  digifabCameraPath: (slug: string, connId: string, deviceId: string) =>
    `/orgs/${slug}/modules/digifab/fleet/${connId}/${encodeURIComponent(deviceId)}/camera`,
  /** The URL the widget opens an EventSource on. */
  aiChatTurnEventsUrl: (slug: string, turnId: string, after = 0) =>
    `/api/v1/orgs/${slug}/modules/core-ai/chat/turns/${turnId}/events?after=${after}`,
  // Raw URL for a feedback screenshot (super-admin only). Goes through useImageSrc
  // (Bearer → blob) like other authed images.
  feedbackAttachmentRawUrl: (feedbackId: string, fileId: string, variant?: "thumb" | "medium") =>
    `/api/v1/super-admin/feedback/${feedbackId}/attachments/${fileId}/raw${variant ? `?variant=${variant}` : ""}`,
};
