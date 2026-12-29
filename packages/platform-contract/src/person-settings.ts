export interface PersonSettingAction {
  label: string;
  screen: string;
  fields: Record<string, { label: string; type: "text" | "boolean" | "number" | "json"; required?: boolean; oneOf?: string; with?: string }>;
  input?: "credentials" | "backup";
}

/** Public arguments only. Credentials arrive with the person's answer, never with an ask. */
export const PERSON_SETTING_ACTIONS = {
  "platform:make-api-token": {
    label: "Make an API token", screen: "/configuration/tokens",
    fields: { name: { label: "Token name", type: "text", required: true }, access: { label: "Access: look, change or full (omit when naming capability scopes)", type: "text", oneOf: "permissions" }, scopes: { label: "Exact workspace-bound capability scopes (omit when naming access)", type: "json", oneOf: "permissions" }, expires_at: { label: "Expiry (ISO date and time)", type: "text", required: true }, recipient: { label: "Registered secret hand-off recipient (omit to show once to the owner)", type: "text", with: "reason" }, reason: { label: "Why this token is needed (required for a hand-off)", type: "text" } },
  },
  "platform:revoke-api-token": {
    label: "Revoke an API token", screen: "/configuration/tokens",
    fields: { token_id: { label: "Token id", type: "text", required: true } },
  },
  "platform:set-up-backup": {
    label: "Set up a backup", screen: "/configuration/backup", input: "credentials",
    fields: { driver: { label: "Backup driver", type: "text", required: true }, label: { label: "Destination name", type: "text", required: true }, config: { label: "Public destination settings", type: "json", required: true }, schedule: { label: "Schedule: off, daily or weekly", type: "text", required: true }, retention: { label: "Backups to keep", type: "number", required: true } },
  },
  "platform:run-backup": {
    label: "Run a backup", screen: "/configuration/backup",
    fields: { destination_id: { label: "Destination id", type: "text", required: true } },
  },
  "platform:restore-backup-to-new-workspace": {
    label: "Restore a backup to a new workspace", screen: "/configuration/backup", input: "backup",
    fields: { name: { label: "New workspace name", type: "text", required: true }, archive_sha256: { label: "Backup SHA-256", type: "text", required: true } },
  },
  "platform:add-ai-key": {
    label: "Add an AI key", screen: "/configuration/ai", input: "credentials",
    fields: { provider_id: { label: "AI provider", type: "text", required: true }, label: { label: "Connection name", type: "text", required: true }, enabled: { label: "Use this connection", type: "boolean", required: true } },
  },
  "platform:replace-ai-key": {
    label: "Replace an AI key", screen: "/configuration/ai", input: "credentials",
    fields: { provider_row_id: { label: "Connection id", type: "text", required: true } },
  },
  "platform:remove-ai-key": {
    label: "Remove an AI key", screen: "/configuration/ai",
    fields: { provider_row_id: { label: "Connection id", type: "text", required: true } },
  },
} as const satisfies Record<string, PersonSettingAction>;

export type PersonSettingId = keyof typeof PERSON_SETTING_ACTIONS;
export function personSettingAction(id: string): PersonSettingAction | undefined {
  return Object.hasOwn(PERSON_SETTING_ACTIONS, id) ? PERSON_SETTING_ACTIONS[id as PersonSettingId] : undefined;
}

export interface OwnerSettingResult { step: number; token: string }
export const REQUESTED_TOKEN_SOURCE = "assistant-setting-token";
export interface RequestedTokenProvenance {
  kind: "requested-token";
  request_id: string;
  asked_by: string;
  asked_at: string;
  asker_user_id: string;
  asker_door: string;
  approved_by: string;
  approved_name: string;
  approved_at: string;
  reason: string | null;
  recipient?: string;
  handoff_id?: string;
  collect_by?: string;
  collected_at?: string;
}
export function requestedTokenProvenance(value: unknown): RequestedTokenProvenance | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const a = value as Record<string, unknown>;
  if (a.kind !== "requested-token" || !["request_id", "asked_by", "asked_at", "asker_user_id", "asker_door", "approved_by", "approved_name", "approved_at"].every((key) => typeof a[key] === "string")) return null;
  if (["recipient", "handoff_id", "collect_by", "collected_at"].some((key) => a[key] !== undefined && typeof a[key] !== "string")) return null;
  if (a.reason !== null && typeof a.reason !== "string") return null;
  return a as unknown as RequestedTokenProvenance;
}
export interface SettingStepView {
  label: string;
  values: string[];
  input?: "credentials" | "backup";
  token_delivery?: "owner" | "recipient";
  credential_fields?: Array<{ key: string; label: string; secret: boolean; choices?: Array<{ value: string; label: string }> }>;
}
