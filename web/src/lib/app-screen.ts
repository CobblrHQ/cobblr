// A wall screen paired to one app (#10295): its token, kept on the tablet,
// and what the Player's blocks ask it. The blocks draw the same app a person
// sees; where a block would act for the person looking, there is nobody, and
// it asks this instead.
import { createContext, useContext } from "react";
import type { AppScreenSelf } from "@cobblr/platform-contract/app-screen";
import type { AppInvokeBody } from "./app-invoke";

export type ScreenReply = { ok: true; data: unknown } | { ok: false; error: string; code?: string };

export interface AppScreen {
  /** The screen's own token. Never handed to an app's code. */
  token: string;
  self: AppScreenSelf;
  frameDoc: (html: string) => Promise<string>;
  /** An action the app's code asked for. */
  press: (body: AppInvokeBody) => Promise<ScreenReply>;
  /** The room's open questions, and an answer to one. */
  questions: () => Promise<ScreenReply>;
  answer: (questionId: string, answerId: string) => Promise<ScreenReply>;
  /** Told when a question came or went, or the screen's own permissions did. */
  onQuestions: (fn: () => void) => () => void;
}

export const AppScreenContext = createContext<AppScreen | null>(null);

/** The wall screen this page is, or null for a person's own page. */
export function useAppScreen(): AppScreen | null {
  return useContext(AppScreenContext);
}

const key = (slug: string, app: string) => `cobblr.app-screen.${slug}.${app}`;

export function readAppScreenToken(slug: string, app: string): string | null {
  try {
    return localStorage.getItem(key(slug, app));
  } catch {
    return null;
  }
}

export function saveAppScreenToken(slug: string, app: string, token: string | null): void {
  try {
    if (token) localStorage.setItem(key(slug, app), token);
    else localStorage.removeItem(key(slug, app));
  } catch {
    // A browser that keeps nothing asks for approval again next time.
  }
}
