// A setting an assistant may ask its owner to change (#9913 follow-up).
//
// The owner should never have to hunt through menus for a switch the
// assistant needs. The assistant asks, quoting the owner's words; Cobblr
// stores the request and asks the owner to approve it in a notification and on
// the approvals page. Only the owner, in their own signed-in session, can
// approve: no assistant, token or app approves anything.
//
// The list is closed on purpose. A setting an assistant may ask for is a
// decision made here, one row, and the api's registry (assistant-setting-
// requests.ts) must give it an `apply` or the types refuse to compile.

export const ASSISTANT_SETTING_IDS = ["may-start-prints", "notification-channels", "secret-recipient", "run-action", "registered-change", "action-sequence"] as const;
export type AssistantSettingId = (typeof ASSISTANT_SETTING_IDS)[number];

export function isAssistantSettingId(v: unknown): v is AssistantSettingId {
  return typeof v === "string" && (ASSISTANT_SETTING_IDS as readonly string[]).includes(v);
}

/** What the owner reads about each setting an assistant may ask for. */
export const ASSISTANT_SETTINGS: Record<AssistantSettingId, { label: string; asks: (who: string, args: unknown) => string; alreadyOn: string }> = {
  "action-sequence": {
    label: "Ordered settings steps",
    asks: (who, args) => {
      const steps = (args as { steps?: Array<{ view: { label: string; values: string[] } }> } | null)?.steps ?? [];
      return `${who} asks you to run these steps in order, once: ${steps.map((s, i) => `${i + 1}. ${s.view.label}: ${s.view.values.join("; ")}`).join(". ")}. A failed step stops the rest. Private input is entered only on the Approvals page.`;
    },
    alreadyOn: "Those steps were already answered.",
  },
  "registered-change": {
    label: "Workspace change",
    asks: (_who, args) => String((args as { summary?: unknown } | null)?.summary ?? "A workspace change"),
    alreadyOn: "That change is already in place.",
  },
  "may-start-prints": {
    label: "May start prints when I tell it to",
    asks: (who) => `${who} asks to be allowed to start prints when you tell it to.`,
    alreadyOn: "This connection is already allowed to start prints when the owner tells it to.",
  },
  "secret-recipient": {
    label: "Who may be handed a stored secret",
    asks: (who, args) => {
      const a = (args ?? {}) as { name?: unknown; fingerprint?: unknown; switch_on?: unknown };
      return `${who} asks to add “${String(a.name ?? "")}” as a recipient of secrets, with key ${String(a.fingerprint ?? "")}.${a.switch_on ? " This also switches the secret hand-off on." : ""} Every secret still needs its own yes from you.`;
    },
    alreadyOn: "That recipient is already added, with that key.",
  },
  // Left by the invoke door when an assistant calls an action that needs its
  // person (assistant-run-requests.ts), never named by the assistant itself.
  "run-action": {
    label: "One action, once",
    asks: (who, args) => {
      const a = (args ?? {}) as { label?: unknown; on?: unknown; shows?: unknown };
      const shows = Array.isArray(a.shows) ? a.shows.map(String) : [];
      return `${who} asks you to run “${String(a.label ?? "an action")}”${a.on ? ` on “${String(a.on)}”` : ""}, once.${shows.length ? ` ${shows.map((s) => (/[.!?…)]$/.test(s) ? s : `${s}.`)).join(" ")}` : ""}`;
    },
    alreadyOn: "That was already done.",
  },
  "notification-channels": {
    label: "Which channels a kind of notification uses",
    asks: (who, args) => {
      const a = (args ?? {}) as { kind_label?: unknown; how?: unknown };
      const kind = typeof a.kind_label === "string" && a.kind_label ? `“${a.kind_label}”` : "a kind of notification";
      const how = typeof a.how === "string" && a.how ? a.how : "the channels it names";
      return `${who} asks to send ${kind} notifications only by ${how}.`;
    },
    alreadyOn: "Those notifications already go only that way.",
  },
};

/** What a setting that takes arguments reads from the call (kind, channels). */
export interface SettingArgs {
  [key: string]: unknown;
}

/** How long a setting request waits: long enough to be answered in a batch. */
export const SETTING_REQUEST_TTL_MS = 24 * 60 * 60_000;

export const SETTING_REQUEST_SUBJECT = "assistant_setting_request";
export const SETTING_REQUEST_APPROVE_ACTION = "platform:approve-setting-request";
export const SETTING_REQUEST_DECLINE_ACTION = "platform:decline-setting-request";
export const REQUEST_SETTING_ACTION = "platform:request-setting-change";
export const READ_REQUESTS_ACTION = "platform:read-assistant-requests";

export const APPROVALS_PATH = "/approvals";

export const SETTING_WORDS_NEEDED =
  "Nothing was asked of the owner, because the call quoted none of their words. If the owner asked for this, call again with words: what the owner said, quoted. Do not ask for a setting on your own initiative.";

export function waitingSettingSentence(ids: Array<{ id: string; setting: string; expires_at: string }>, group: string | null): string {
  const list = ids.map((r) => `${r.setting} (request ${r.id}, lapses ${r.expires_at})`).join("; ");
  return `Waiting for the owner to approve in Cobblr: ${list}${group ? ` [group ${group}]` : ""}. Nothing changes until they do. Do not ask again to push it; read the outcome with ${READ_REQUESTS_ACTION}.`;
}

export interface SettingChangeProvider {
  prepare(orgId: string, args: SettingArgs): Promise<{ ok: true; args: SettingArgs; subject: string } | { ok: false; code: string; message: string }>;
  apply(orgId: string, userId: string, args: SettingArgs): Promise<{ ok: true; summary: string } | { ok: false; message: string }>;
}
const changeProviders = new Map<string, SettingChangeProvider>();
export function registerSettingChangeProvider(id: string, provider: SettingChangeProvider): void {
  changeProviders.set(id, provider);
}
export function settingChangeProvider(args: SettingArgs | null): SettingChangeProvider | undefined {
  return typeof args?.provider === "string" ? changeProviders.get(args.provider) : undefined;
}
