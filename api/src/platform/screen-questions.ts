// The room's open questions, for an app (#10300). The question itself, where
// it is kept and what an answer sets off are platform().roomQuestions; this is
// what an app is told of it, and what a paired wall screen may answer.
//
// An answer that only says something needs the owner's word that this screen
// may answer. One that heats or starts is a press on that machine: it needs
// the machine ticked for such an action (#10302) and the Player's own
// question first. An answer is given once; whoever is second hears who was
// first.

import { platform } from "@cobblr/platform-contract";
import { screenMachines, type AppQuestion, type RequestScreen, type ScreenMachine } from "@cobblr/platform-contract/app-screen";
import type { OpenRoomQuestion, PlatformRoomQuestions, RoomAnswer, RoomAnswerEffect } from "@cobblr/platform-contract/room-question";
import { moduleEnabledForOrg } from "./entities.js";
import type { JudgedPress, PressRefusal } from "./screen-press.js";

export type AnswerReply = { state: "answered" } | { state: "already"; by: { name: string }; at: string } | { state: "gone" };

/** What the room keeps for this server alone (room-questions.ts), and a module
 *  never sees: how an answer gets in, and that the open questions changed. */
export interface Answering {
  answer?(p: { orgId: string; questionId: string; answerId: string; by: { userId: string | null; name: string } }): Promise<AnswerReply>;
  onChange?(orgId: string, fn: () => void): () => void;
}

function seam(): (PlatformRoomQuestions & Answering) | null {
  return (platform() as { roomQuestions?: PlatformRoomQuestions & Answering }).roomQuestions ?? null;
}

const refuse = (status: number, code: string, message: string): { refusal: PressRefusal } => ({ refusal: { status, code, message } });

// SINGLE-PROCESS-SAFE: the questions this process lately saw open, so a tap a moment too late is judged as it would have been and hears who was first. One it never saw is only said to be over.
const lately = new Map<string, { q: OpenRoomQuestion; until: number }>();
const LATELY_MS = 10 * 60_000;

function remember(orgId: string, open: readonly OpenRoomQuestion[]): void {
  const now = Date.now();
  if (lately.size > 500) for (const [k, v] of lately) if (v.until < now) lately.delete(k);
  for (const q of open) lately.set(`${orgId}:${q.id}`, { q, until: now + LATELY_MS });
}

/** The questions open now, soonest needed first. None where nothing asks any. */
export async function openQuestions(orgId: string): Promise<OpenRoomQuestion[]> {
  const order = { now: 0, soon: 1, whenever: 2 } as const;
  const open = (await seam()?.open(orgId)) ?? [];
  remember(orgId, open);
  return open.filter((q) => Date.parse(q.expiresAt) > Date.now()).sort((a, b) => order[a.urgency] - order[b.urgency] || a.askedAt.localeCompare(b.askedAt));
}

/** The machine a question is about, by the module that owns it, and the ticks
 *  that would cover an answer with this effect. */
async function machineOf(orgId: string, q: OpenRoomQuestion): Promise<{ machine: ScreenMachine; covers: Record<"heat" | "start", readonly string[]> } | null> {
  if (!q.subject) return null;
  for (const { module, machines } of screenMachines()) {
    const machine = (await moduleEnabledForOrg(orgId, module)) ? await machines.ofRecord(orgId, q.subject) : null;
    if (machine) return { machine, covers: machines.answers };
  }
  return null;
}

type About = Awaited<ReturnType<typeof machineOf>>;

/** Why this screen may not give an answer with this effect, or null. */
function answerRefusal(screen: RequestScreen, effect: RoomAnswerEffect, about: About): PressRefusal | null {
  if (screen.held) return refuse(403, "app_screen_held", "The app changed since its owner allowed this. They can allow it again under Configuration, Devices, App screens.").refusal;
  if (effect === "say") return screen.grant.answer ? null : refuse(403, "app_screen_looks_only", "This screen may not answer. The workspace's owner can allow it under Configuration, Devices, App screens.").refusal;
  const ticked = !!about && screen.grant.actions.some((a) => about.covers[effect].includes(a.action_id) && a.machines.some((m) => m.id === about.machine.id));
  return ticked ? null : refuse(403, "app_screen_looks_only", effect === "heat" ? "This answer heats the machine, and this screen may not do that." : "This answer starts the machine, and this screen may not do that.").refusal;
}

function told(q: OpenRoomQuestion, may: (a: RoomAnswer) => boolean): AppQuestion {
  return {
    id: q.id,
    machine: q.subject ? { ...q.subject } : null,
    sentence: q.sentence,
    detail: q.detail ?? null,
    picture: q.imageFileId ? `/modules/core-files/files/${q.imageFileId}/raw` : null,
    answers: q.answers.map((a) => ({ id: a.id, label: a.label, colour: a.swatch ?? null, effect: a.effect, allowed: may(a) })),
    urgency: q.urgency,
    asked_at: q.askedAt,
    valid_until: q.expiresAt,
  };
}

/** The open questions as an app reads them. With no screen (a person has the
 *  app open) nothing can be answered through it. */
export async function questionsForApp(orgId: string, screen: RequestScreen | null): Promise<AppQuestion[]> {
  const out: AppQuestion[] = [];
  for (const q of await openQuestions(orgId)) {
    const about = screen && q.answers.some((a) => a.effect !== "say") ? await machineOf(orgId, q) : null;
    out.push(told(q, (a) => !!screen && !answerRefusal(screen, a.effect, about)));
  }
  return out;
}

export interface JudgedAnswer {
  question: OpenRoomQuestion;
  answer: RoomAnswer;
  /** The press this answer is, when it heats or starts: what the Player asks
   *  about, and what its confirmation is bound to. */
  press: JudgedPress | null;
  /** False when it closed a moment ago: worth asking who was first, not
   *  worth asking a person to confirm. */
  open: boolean;
}

/** Said when nobody can say who was first. */
export const GONE = "That question is over. The machine no longer waits for it.";

/** May this screen give this answer, before any confirmation? A question that
 *  just closed is held to the same: being late opens no other way in. */
export async function judgeAnswer(p: { orgId: string; screen: RequestScreen; byAssistant: boolean; questionId: string; answerId: string }): Promise<JudgedAnswer | { refusal: PressRefusal }> {
  if (p.byAssistant) return refuse(403, "needs_a_person", "Only someone standing at the screen answers this.");
  const standing = (await openQuestions(p.orgId)).find((q) => q.id === p.questionId);
  const late = lately.get(`${p.orgId}:${p.questionId}`);
  const question = standing ?? (late && late.until > Date.now() ? late.q : null);
  if (!question) return refuse(410, "question_over", GONE);
  const open = !!standing;
  const answer = question.answers.find((a) => a.id === p.answerId);
  if (!answer) return refuse(400, "no_such_answer", "That is not one of the answers to this question.");
  const about = answer.effect === "say" ? null : await machineOf(p.orgId, question);
  const refusal = answerRefusal(p.screen, answer.effect, about);
  if (refusal) return { refusal };
  if (!about) return { question, answer, press: null, open };
  const says = [question.sentence, ...(question.detail ? [question.detail] : []), answer.effect === "heat" ? "The machine heats or feeds filament." : "The machine starts and moves."];
  return { question, answer, press: { actionId: `room-question:${question.id}`, label: `Answer: ${answer.label}`, entity: null, press: { machine: { ...about.machine, name: about.machine.name || (question.subject?.name ?? "") }, args: { answer: answer.id, asked: says }, says }, asks: true }, open };
}

/** Give it. One answer counts; the seam decides whose. */
export async function giveAnswer(p: { orgId: string; screen: Pick<RequestScreen, "name">; questionId: string; answerId: string }): Promise<{ ok: true } | { refusal: PressRefusal }> {
  const questions = seam();
  if (!questions?.answer) return refuse(501, "answers_not_taken", "This server cannot take an answer from a screen yet. Answer it on your phone.");
  const r = await questions.answer({ orgId: p.orgId, questionId: p.questionId, answerId: p.answerId, by: { userId: null, name: p.screen.name } });
  if (r.state === "answered") {
    questionsChanged(p.orgId);
    return { ok: true };
  }
  if (r.state === "already") return refuse(409, "question_already_answered", `${r.by.name} answered this first.`);
  return refuse(410, "question_over", GONE);
}

// ── Told at once ───────────────────────────────────────────────────────────

interface Watch {
  fns: Set<() => void>;
  stop: () => void;
}
// SINGLE-PROCESS-SAFE: who listens on this process. Each process that has a listener looks for itself.
const watching = new Map<string, Watch>();
const LOOK_MS = 2_000;

function questionsChanged(orgId: string): void {
  for (const fn of [...(watching.get(orgId)?.fns ?? [])]) fn();
}

/** Without a seam that says so, the open list is read every two seconds while
 *  somebody listens, and only a list that differs is told. */
function look(orgId: string): () => void {
  let seen: string | null = null;
  let busy = false;
  const read = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = JSON.stringify((await openQuestions(orgId)).map((q) => [q.id, q.sentence, q.answers, q.expiresAt]));
      if (seen !== null && seen !== now) questionsChanged(orgId);
      seen = now;
    } catch (err) {
      console.warn("[app-screens] could not look for open questions:", (err as Error).message);
    } finally {
      busy = false;
    }
  };
  void read(); // DETACHED: a first look; it catches its own failure
  // SINGLE-PROCESS-SAFE: a look on behalf of the streams open here, stopped with the last of them.
  const timer = setInterval(() => void read(), LOOK_MS);
  return () => clearInterval(timer);
}

/** Told when a question comes or goes in this workspace. */
export function onQuestionsChanged(orgId: string, fn: () => void): () => void {
  let w = watching.get(orgId);
  if (!w) {
    const questions = seam();
    if (!questions) return () => undefined;
    w = { fns: new Set(), stop: () => undefined };
    watching.set(orgId, w);
    w.stop = questions.onChange ? questions.onChange(orgId, () => questionsChanged(orgId)) : look(orgId);
  }
  w.fns.add(fn);
  return () => {
    w!.fns.delete(fn);
    if (w!.fns.size === 0 && watching.get(orgId) === w) {
      watching.delete(orgId);
      w!.stop();
    }
  };
}
