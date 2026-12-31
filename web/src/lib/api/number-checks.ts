import type { NumberReport } from "@cobblr/platform-contract/number-checks";
import { request } from "./client";

export const numberChecksApi = {
  runNumberChecks: (slug: string) => request<NumberReport>("GET", `/orgs/${slug}/number-checks/run`),
};
