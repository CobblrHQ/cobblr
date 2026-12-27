import type { PrintLayout, ResolvedPrintForm } from "@cobblr/platform-contract/print-form";
import type { RoleLayoutRow } from "@cobblr/platform-contract/role-layout";
import { request } from "./client";

export interface PrintFormState {
  id: string;
  label: string;
  kind: string;
  standard: boolean;
  layout: PrintLayout | null;
  form: ResolvedPrintForm;
}

export const workWaysApi = {
  listRoleLayouts: (slug: string) => request<{ items: RoleLayoutRow[]; roles: Array<{ id: string; name: string }> }>("GET", `/orgs/${slug}/role-layouts`),
  putRoleLayout: (slug: string, body: { role_key: string; entity_kind: string; name: string; reset?: boolean; label?: string | null; hidden?: boolean | null; order?: number | null; required?: boolean | null; default_value?: string | null }) =>
    request<unknown>("PUT", `/orgs/${slug}/role-layouts`, body),
  listPrintForms: (slug: string) => request<{ items: PrintFormState[] }>("GET", `/orgs/${slug}/print-forms`),
  printFormRecords: (slug: string, id: string) => request<{ items: Array<{ id: string; label: string }> }>("GET", `/orgs/${slug}/print-forms/${encodeURIComponent(id)}/records`),
  printFormPage: (slug: string, id: string, recordId: string) => request<{ html: string }>("GET", `/orgs/${slug}/print-forms/${encodeURIComponent(id)}/page?record=${encodeURIComponent(recordId)}`),
  previewPrintForm: (slug: string, id: string, recordId: string, layout: PrintLayout | null) =>
    request<{ html: string }>("POST", `/orgs/${slug}/print-forms/${encodeURIComponent(id)}/preview`, { record_id: recordId, layout }),
  savePrintForm: (slug: string, id: string, layout: PrintLayout | null) => request<unknown>("PUT", `/orgs/${slug}/print-forms/${encodeURIComponent(id)}`, { layout }),
};
