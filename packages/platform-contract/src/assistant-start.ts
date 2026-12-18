// The owner's switch that lets one assistant connection start a print.
//
// A machine is never started by an assistant on its own say-so: the action
// that starts one is declared `physical`, and every door an assistant uses
// refuses it (action-consent.ts, ai-action-door.ts). This is the one narrow
// opening in that refusal. The workspace owner may switch it on for ONE
// connection (an API token or a connector signed in with OAuth) in ONE
// workspace, and only for an action whose manifest names the single thing
// the switch can unlock: `ownerMayAllow: "start-a-print"`. Everything else
// that is physical, or spends money, stays refused with the switch on.
//
// What the switch does not do is check that the owner said yes. The call
// carries the words the owner used, as the assistant reports them, and Cobblr
// keeps and shows them; it cannot tell they are the owner's.

/** What an action's manifest may say the owner can unlock. Closed on purpose:
 *  a second value is a new decision, made in this file and pinned by name in
 *  scripts/lib/owner-unlockable-actions-pinned.test.ts. */
export const OWNER_MAY_ALLOW = ["start-a-print"] as const;
export type OwnerMayAllow = (typeof OWNER_MAY_ALLOW)[number];

export function isOwnerMayAllow(v: unknown): v is OwnerMayAllow {
  return typeof v === "string" && (OWNER_MAY_ALLOW as readonly string[]).includes(v);
}

/** The words the owner reads beside the switch. The limit is part of it. */
export const START_SWITCH_LABEL = "May start prints when I tell it to";
export const START_SWITCH_LIMIT =
  "Cobblr cannot check that the words are yours; it takes the assistant's word for it. Each start is logged here with the words the assistant says you used, and you are told when one runs.";

/** Where an owner turns it on, in words a refusal can end with. */
export const START_SWITCH_WHERE = "The workspace owner can allow this for this connection under Configuration, Connect an AI assistant.";

/** What the call carries beside the action's own arguments. */
export interface StartAuthorization {
  /** The owner's go-ahead, quoted as the assistant heard it. */
  words: string;
  /** One id for this one intended start, kept for a retry of the same call. */
  request_id: string;
}

/** The fields an authorized start must carry, in the order a refusal names them. */
export const START_REQUIRED_FIELDS = ["authorization.words", "authorization.request_id", "device", "file", "bed_clear"] as const;

/** What list_actions tells an assistant about the call, beside its needs. */
export const START_CALL_HOW =
  "The owner switched this connection on for it. Send authorization { words: what the owner said, quoted, request_id: a fresh id for this one start } beside the call, with device, file and bed_clear: true (only once the bed has been looked at). It starts once per request_id; a second go-ahead with the same words inside 10 minutes is refused. A held, busy, locked or just-finished printer is still refused.";

export const START_WORDS_MAX = 1000;
export const START_REQUEST_ID_MAX = 200;

/** The same words under a new request id inside this window are a retry loop. */
export const START_SAME_WORDS_WINDOW_MS = 10 * 60_000;

/** Which required fields a call lacks, by name. Pure. `bed_clear` must be the
 *  boolean true in the call itself: an earlier recorded verdict never stands in. */
export function missingStartFields(body: { authorization?: unknown; args?: Record<string, unknown> | null }): string[] {
  const missing: string[] = [];
  const a = (body.authorization ?? null) as { words?: unknown; request_id?: unknown } | null;
  const args = body.args ?? {};
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (!text(a?.words)) missing.push("authorization.words");
  else if (text(a?.words).length > START_WORDS_MAX) missing.push(`authorization.words (at most ${START_WORDS_MAX} characters)`);
  if (!text(a?.request_id)) missing.push("authorization.request_id");
  else if (text(a?.request_id).length > START_REQUEST_ID_MAX) missing.push(`authorization.request_id (at most ${START_REQUEST_ID_MAX} characters)`);
  if (!text(args.device)) missing.push("device");
  if (!text(args.file)) missing.push("file");
  if (args.bed_clear !== true) missing.push("bed_clear");
  return missing;
}

/** The sentence for a call that lacks fields. */
export function missingStartSentence(missing: readonly string[]): string {
  return `Starting a print on the owner's go-ahead needs ${missing.join(", ")} in the call. authorization is { words: what the owner said, quoted, request_id: a fresh id for this one start }; device and file say which printer and which file; bed_clear must be true, said in this call, and only once the bed has been looked at.`;
}

/** Words as compared for "the same words": case, spacing and ends ignored. */
export function normaliseWords(words: string): string {
  return words.trim().toLowerCase().replace(/\s+/g, " ");
}

// ── a refused start leaves a confirm (#9928) ─────────────────────────────

/** How long a start request an assistant left waits for its owner. */
export const START_REQUEST_TTL_MS = 30 * 60_000;

/** The platform actions behind the two buttons on the owner's card. Only the
 *  person the request is for can press them (assistant-start-requests.ts). */
/** The entity type a start request's notification names (its subject). */
export const START_REQUEST_SUBJECT = "assistant_start_request";
export const START_REQUEST_START_ACTION = "platform:start-assistant-request";
export const START_REQUEST_DECLINE_ACTION = "platform:decline-assistant-request";

/** What a refused assistant is told once a request is waiting for its owner. */
export function startRequestWaitingSentence(requestId: string, stillWaiting: boolean): string {
  return `${stillWaiting ? "That request is still waiting" : "A request is waiting"} for the owner in Cobblr (request ${requestId}). Nothing starts until they tap Start there; it lapses in 30 minutes. Do not call again to push it: tell the owner to look at their notifications.`;
}

/** The sentence a refused start gets when the call carried none of the owner's
 *  words: no request is raised, so nothing is waiting for anyone. */
export const START_REQUEST_NEEDS_WORDS =
  "Nothing was asked of the owner, because the call quoted none of their words. If the owner asked you to start this print, call again with authorization { words: what the owner said, quoted } and Cobblr will ask them to approve it in their notifications. Do not ask for approval on your own initiative.";

/** What a refused assistant is told once a request is waiting, with its time. */
export function startRequestWaitingUntil(requestId: string, stillWaiting: boolean, expiresAtIso: string): string {
  return `${startRequestWaitingSentence(requestId, stillWaiting)} It lapses at ${expiresAtIso}. Read how it went with platform:read-assistant-requests (request_id ${requestId}).`;
}
