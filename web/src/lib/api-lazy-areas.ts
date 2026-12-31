import { activityApi } from "./api/activity";
import { adminApi } from "./api/admin";
import { aiApi } from "./api/ai";
import { assetsApi } from "./api/assets";
import { authoringApi } from "./api/authoring";
import { bundlesApi } from "./api/bundles";
import { calendarApi } from "./api/calendar";
import { catalogsApi } from "./api/catalogs";
import { digifabApi } from "./api/digifab";
import { discussionApi } from "./api/discussion";
import { documentsApi } from "./api/documents";
import { entitiesApi } from "./api/entities";
import { feedbackApi } from "./api/feedback";
import { fieldsApi } from "./api/fields";
import { filesApi } from "./api/files";
import { importApi } from "./api/import";
import { integrationsApi } from "./api/integrations";
import { inventoryApi } from "./api/inventory";
import { labelsApi } from "./api/labels";
import { machinesApi } from "./api/machines";
import { maintenanceApi } from "./api/maintenance";
import { membersApi } from "./api/members";
import { numberChecksApi } from "./api/number-checks";
import { peopleApi } from "./api/people";
import { printApi } from "./api/print";
import { publicSurfacesApi } from "./api/public-surfaces";
import { purchasesApi } from "./api/purchases";
import { recordAccessApi } from "./api/record-access";
import { recordsApi } from "./api/records";
import { scanApi } from "./api/scan";
import { searchApi } from "./api/search";
import { sharingApi } from "./api/sharing";
import { tagsApi } from "./api/tags";
import { templatesApi } from "./api/templates";
import { unitsApi } from "./api/units";
import { vaultApi } from "./api/vault";
import { viewsApi } from "./api/views";
import { workWaysApi } from "./api/work-ways";
import type { NotAsync } from "./lazy-api";

/** Loaded as one chunk apart from the first load (lib/lazy-api.ts). */
export const lazyAreas = {
  ...activityApi,
  ...adminApi,
  ...aiApi,
  ...assetsApi,
  ...authoringApi,
  ...bundlesApi,
  ...calendarApi,
  ...catalogsApi,
  ...digifabApi,
  ...discussionApi,
  ...documentsApi,
  ...entitiesApi,
  ...feedbackApi,
  ...fieldsApi,
  ...filesApi,
  ...importApi,
  ...integrationsApi,
  ...inventoryApi,
  ...labelsApi,
  ...machinesApi,
  ...maintenanceApi,
  ...membersApi,
  ...numberChecksApi,
  ...peopleApi,
  ...printApi,
  ...publicSurfacesApi,
  ...purchasesApi,
  ...recordAccessApi,
  ...recordsApi,
  ...scanApi,
  ...searchApi,
  ...sharingApi,
  ...tagsApi,
  ...templatesApi,
  ...unitsApi,
  ...vaultApi,
  ...viewsApi,
  ...workWaysApi,
};

/** Compile-time: an area here that has a method returning something other than a promise fails this line. */
export const everyLazyMethodIsAsync: [NotAsync<typeof lazyAreas>] extends [never] ? true : never = true;
