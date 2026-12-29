import type { AudienceChoice } from "@cobblr/platform-contract/record-access";
import { ApiError, request } from "./client";

export interface SensitivityLabel {
  id: string;
  name: string;
  banner: string;
  handling: string | null;
  color: string;
  /** Null: everyone in the workspace. */
  audience: string[] | null;
  allow_public: boolean;
  allow_ai: boolean;
}
export type SensitivityLabelInput = Omit<SensitivityLabel, "id">;
export interface RecordAccess {
  kind: string;
  id: string;
  restricted: { audience: string[]; audience_names: string[]; note: string | null } | null;
  labels: Array<SensitivityLabel & { audience_names: string[] | null }>;
  available_labels: Array<{ id: string; name: string; color: string }>;
  can_manage: boolean;
}
export interface RecordExport {
  id: string;
  record_id: string;
  record_kind: string;
  record_title: string;
  label_names: string[];
  user_name: string | null;
  how: string;
  detail: string | null;
  at: string;
}

const enc = encodeURIComponent;

export const recordAccessApi = {
  recordAccess: (slug: string, kind: string, id: string) => request<RecordAccess>("GET", `/orgs/${slug}/modules/core-record-access/records/${enc(kind)}/${enc(id)}`),
  accessAudience: (slug: string) => request<{ items: AudienceChoice[] }>("GET", `/orgs/${slug}/modules/core-record-access/audience`),
  listSensitivityLabels: (slug: string) => request<{ items: SensitivityLabel[]; can_manage: boolean }>("GET", `/orgs/${slug}/modules/core-record-access/labels`),
  /** False where the module is off: nothing here is labelled then. */
  recordLabelsUsed: async (slug: string): Promise<boolean> => {
    try {
      return (await request<{ items: SensitivityLabel[] }>("GET", `/orgs/${slug}/modules/core-record-access/labels`)).items.length > 0;
    } catch (e) {
      // 404-is: a-module-off: a workspace without record access has no labels to show
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return false;
      throw e;
    }
  },
  saveSensitivityLabel: (slug: string, id: string | null, body: SensitivityLabelInput) =>
    id ? request<SensitivityLabel>("PUT", `/orgs/${slug}/modules/core-record-access/labels/${id}`, body) : request<SensitivityLabel>("POST", `/orgs/${slug}/modules/core-record-access/labels`, body),
  deleteSensitivityLabel: (slug: string, id: string) => request<void>("DELETE", `/orgs/${slug}/modules/core-record-access/labels/${id}`),
  restrictRecord: (slug: string, kind: string, id: string, body: { audience: string[]; note: string | null }) => request<unknown>("PUT", `/orgs/${slug}/modules/core-record-access/records/${enc(kind)}/${enc(id)}/rule`, body),
  openUpRecord: (slug: string, kind: string, id: string) => request<void>("DELETE", `/orgs/${slug}/modules/core-record-access/records/${enc(kind)}/${enc(id)}/rule`),
  labelRecord: (slug: string, kind: string, id: string, body: { label: string; even_if_hidden?: boolean }) =>
    request<{ label: string; hidden_from_you: boolean }>("POST", `/orgs/${slug}/modules/core-record-access/records/${enc(kind)}/${enc(id)}/labels`, body),
  unlabelRecord: (slug: string, kind: string, id: string, labelId: string) => request<void>("DELETE", `/orgs/${slug}/modules/core-record-access/records/${enc(kind)}/${enc(id)}/labels/${labelId}`),
  recordPrinted: (slug: string, kind: string, id: string) => request<void>("POST", `/orgs/${slug}/modules/core-record-access/records/${enc(kind)}/${enc(id)}/printed`, { detail: "Page printed from the browser" }),
  listRecordExports: (slug: string, offset: number) => request<{ items: RecordExport[]; total: number | null; complete: boolean }>("GET", `/orgs/${slug}/modules/core-record-access/exports?limit=50&offset=${offset}`),
};
