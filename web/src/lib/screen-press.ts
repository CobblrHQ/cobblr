// What happens when an app on a wall screen asks for an action (#10302): the
// server says whether it may and in what words, a person says yes to those
// words, and only then is the action sent, with the key that yes made. The
// app hears what came of it and never the key.
import type { ScreenConfirmation } from "@cobblr/platform-contract/app-screen";
import { errorSentence } from "@cobblr/platform-web";
import { api, ApiError } from "./api";
import type { AppInvokeBody } from "./app-invoke";
import type { ScreenReply } from "./app-screen";

export type AskPerson = (confirm: ScreenConfirmation) => Promise<boolean | null>;

export const screenRefusal = (e: unknown): ScreenReply => ({
  ok: false,
  error: e instanceof ApiError ? errorSentence(e) : "The screen could not reach the workspace. Nothing was sent.",
  ...(e instanceof ApiError ? { code: e.code } : {}),
});

/** Ask the person, or null when they said yes. */
export async function askFirst(confirm: ScreenConfirmation, ask: AskPerson): Promise<ScreenReply | null> {
  const yes = await ask(confirm);
  if (yes === null) return { ok: false, error: "The screen is already asking something. Answer that first.", code: "already_asking" };
  return yes ? null : { ok: false, error: "Nobody said yes, so nothing was done.", code: "not_confirmed" };
}

/** An answer to an open question (#10300). One that heats or starts is asked
 *  about first, as a press on that machine is. */
export async function answerOnScreen(slug: string, questionId: string, answerId: string, ask: AskPerson): Promise<ScreenReply> {
  try {
    const { confirm } = await api.appScreenAnswerConfirm(slug, questionId, answerId);
    if (confirm) {
      const no = await askFirst(confirm, ask);
      if (no) return no;
    }
    return { ok: true, data: await api.appScreenAnswer(slug, questionId, answerId, confirm?.key) };
  } catch (e) {
    return screenRefusal(e);
  }
}

export async function pressOnScreen(slug: string, body: AppInvokeBody, ask: AskPerson): Promise<ScreenReply> {
  // Built from its four parts: whatever else the app's message carried, a
  // made-up confirmation included, stops here.
  const press = { actionId: body.actionId, entityKind: body.entityKind, entityId: body.entityId, args: body.args };
  try {
    const { confirm } = await api.appScreenConfirm(slug, press);
    if (confirm) {
      const no = await askFirst(confirm, ask);
      if (no) return no;
    }
    const sent = await api.appScreenPress(slug, press, confirm?.key);
    const result = sent.result as { ok?: unknown; error?: unknown; code?: unknown } | null;
    if (result?.ok === false) return { ok: false, error: typeof result.error === "string" ? result.error : "The machine did not do it.", ...(typeof result.code === "string" ? { code: result.code } : {}) };
    return { ok: true, data: sent };
  } catch (e) {
    return screenRefusal(e);
  }
}
