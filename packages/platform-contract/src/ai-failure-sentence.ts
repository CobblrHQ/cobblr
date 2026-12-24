// Why an AI call did not happen, as the one sentence a person reads, from the
// code the router put on its refusal and never from the words of its message.
//
// Five surfaces matched the message for "no provider", "not entitled" or "not
// available" and said the same thing for all of them: "AI isn't enabled for
// this workspace". So somebody whose connection was in, and switched off, or
// refused by its provider, was told they had none (#10072); and the builder,
// for a refused key, showed the provider's JSON. One reading, for all of them.
//
// Buildless subpath: siblings only through the exports map.
import { refusalCodeOf, type AiRefusalCode, type AiRefusalError } from "@cobblr/platform-contract/ai-refusal";
import { NO_AI_HERE, NO_AI_REMEDY } from "@cobblr/platform-contract/no-ai-words";
import { providerReasonOf, providerSentence } from "@cobblr/platform-contract/provider-reason";

const PLACE = "Configuration → AI";

export interface AiFailureSaid {
  code: AiRefusalCode;
  /** The router never asked anybody: there is no AI to ask here for this
   *  person. False when a provider was asked and failed. */
  noAi: boolean;
  message: string;
}

/** The refusal in a person's words, or null for an error the router did not
 *  throw (a caller's own failure keeps its own sentence). */
export function aiFailureSaid(err: unknown): AiFailureSaid | null {
  const code = refusalCodeOf(err);
  if (!code) return null;
  const e = err as AiRefusalError;
  const said = (message: string): AiFailureSaid => ({ code, noAi: code !== "provider_error", message });
  switch (code) {
    case "provider_error":
      return said(
        providerSentence(providerReasonOf(e) ?? "unknown", {
          provider: e.providerLabel ?? "",
          ...(e.door ? { door: e.door } : {}),
          ...(e.retryAfterSec !== undefined ? { retryAfterSec: e.retryAfterSec } : {}),
          ...(e.model ? { model: e.model } : {}),
        }),
      );
    case "switched_off":
      return said(`${e.providerLabel ?? "An AI"} is connected here but switched off. Turn it on under ${PLACE}.`);
    case "operator_disabled":
      return said("AI is switched off for this whole server.");
    case "workspace_disabled":
      return said(`AI is turned off for this workspace. Turn it back on under ${PLACE}.`);
    case "not_entitled":
      return said(`${NO_AI_HERE}. ${NO_AI_REMEDY}.`);
    case "not_shared":
      return said("The AI here is someone else's own connection, which answers only their calls. Ask them to share it, or connect your own under Your account → Connections.");
    case "replay_only":
      return said("There is no recorded reply for this request.");
    case "no_provider":
      // The router's own words where it named what was chosen ("None of your
      // defaults for Cobb chat could answer: ..."); ours where it only said
      // that nothing is there.
      return said(/^(None of |This is a personal document|Personal documents )/.test(e.message) ? e.message : `No AI is connected that can do this here. Connect one under ${PLACE}.`);
  }
}
