// Re-exports only. The client lives in ./api/client.ts and every endpoint in
// its area file under ./api/, so two feature PRs in different areas touch no
// common file here (#7364, lint:api-client-by-area).
export { accountToken, getToken, sessionIdentity, setToken, SESSION_CHANGED, fetchAuthBlobUrl, fetchCsv, ApiError, subscribeConnectivity, subscribeOfflineCopies, OFFLINE_SENTENCE, pingHealth, subscribeWorkspaceShape, noteWorkspaceShape, subscribeWorkspaceWrite, subscribeAiAvailability, idsThatFitAUrl, subscribeDeletedRecord } from "./api/client";
export * from "./api/account";
export * from "./api/actions";
export * from "./api/activity";
export * from "./api/admin";
export * from "./api/ai";
export * from "./api/assets";
export * from "./api/auth";
export * from "./api/authoring";
export * from "./api/bundles";
export * from "./api/calendar";
export * from "./api/catalogs";
export * from "./api/devices";
export * from "./api/digifab";
export * from "./api/paths";
export * from "./api/discussion";
export * from "./api/documents";
export * from "./api/entities";
export * from "./api/feedback";
export * from "./api/fields";
export * from "./api/files";
export * from "./api/import";
export * from "./api/integrations";
export * from "./api/inventory";
export * from "./api/labels";
export * from "./api/locations";
export * from "./api/machines";
export * from "./api/maintenance";
export * from "./api/members";
export * from "./api/notifications";
export * from "./api/number-checks";
export * from "./api/people";
export * from "./api/placement";
export * from "./api/print";
export * from "./api/public-surfaces";
export * from "./api/purchases";
export * from "./api/record-access";
export * from "./api/records";
export * from "./api/scan";
export * from "./api/search";
export * from "./api/sharing";
export * from "./api/tags";
export * from "./api/templates";
export * from "./api/units";
export * from "./api/vault";
export * from "./api/views";
export * from "./api/workspace";

import { accountApi } from "./api/account";
import { actionsApi } from "./api/actions";
import { authApi } from "./api/auth";
import { devicesApi } from "./api/devices";
import { locationsApi } from "./api/locations";
import { notificationsApi } from "./api/notifications";
import { placementApi } from "./api/placement";
import { workspaceApi } from "./api/workspace";
import { pathsApi } from "./api/paths";
import { withLazyAreas } from "./lazy-api";
import { areasNow } from "./api-areas-now";
import { accountStillAsking } from "./api/client";

const eagerApi = {
  ...pathsApi,
  ...accountApi,
  ...actionsApi,
  ...authApi,
  ...devicesApi,
  ...locationsApi,
  ...notificationsApi,
  ...placementApi,
  ...workspaceApi,
};

/** The areas the first screen does not draw (api-lazy-areas.ts) arrive as one chunk, fetched at boot beside the
 *  app's own code (src/main.tsx imports it); a call made before it is in waits for it. */
const lazy = withLazyAreas(eagerApi, () => import("./api-lazy-areas").then((m) => m.lazyAreas), { askedNow: accountStillAsking, now: areasNow });
export const api = lazy.api;
