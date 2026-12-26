// Handing a stored secret to something outside Cobblr (#10043): the words the
// actions, the notice, the routes and the screen agree on.

export const HANDOFF_ASK_ACTION = "platform:request-secret-handoff";
export const HANDOFF_COLLECT_ACTION = "platform:collect-secret-handoff";
export const HANDOFF_APPROVE_ACTION = "platform:approve-secret-handoff";
export const HANDOFF_DECLINE_ACTION = "platform:decline-secret-handoff";
export const HANDOFF_SUBJECT = "secret_handoff";
export const HANDOFF_PATH = "/configuration/secret-hand-off";

/** An ask nobody answers lapses. */
export const HANDOFF_ASK_TTL_MS = 30 * 60_000;
/** An approved hand-off can be read once, within this. */
export const HANDOFF_COLLECT_TTL_MS = 10 * 60_000;
/** The same ask, declined, is not raised again inside this. */
export const HANDOFF_DECLINED_QUIET_MS = 24 * 60 * 60_000;
export const HANDOFF_REASON_MAX = 300;
export const HANDOFF_ITEMS_MAX = 10;
export const HANDOFF_WAITING_MAX = 5;

export interface HandoffRecipient {
  id: string;
  name: string;
  fingerprint: string;
  created_at: string;
  /** Secrets this recipient holds that have changed here since it got them. */
  old_copies: string[];
  last_handed_at: string | null;
}

export interface HandoffAsk {
  id: string;
  recipient: string;
  fingerprint: string;
  secrets: string[];
  reason: string;
  assistant: string;
  status: "waiting" | "approved" | "collected" | "declined" | "expired" | "lapsed";
  expires_at: string;
}

export interface HandoffState {
  enabled: boolean;
  recipients: HandoffRecipient[];
  asks: HandoffAsk[];
  /** Whether the person can prove themselves with a password here. */
  has_password: boolean;
}
