// An answer from a room question's card, sent (#10292): the wall, the page and
// the machine's page all send it here.
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import type { RoomNow } from "@cobblr/platform-contract/room-question-rules";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "./api";
import { roomKey, type RoomCard, type RoomReply } from "./room-screen";

export function sendRoomReply(slug: string, card: RoomCard, r: RoomReply): Promise<unknown> {
  return "decision" in r
    ? api.answerRoomApproval(slug, card.id, r.decision)
    : api.answerRoomQuestion(slug, card.id, { revision: card.revision, answer_id: r.answerId, scanned: r.scanned });
}

export function replyWords(card: RoomCard, r: RoomReply): string {
  if ("decision" in r) return r.decision === "approve" ? "Approved." : "Denied.";
  const label = card.type === "question" ? card.question.answers.find((a) => a.id === r.answerId)?.label : null;
  return label ? `Answered: ${label}.` : "Sent what was scanned.";
}

/** What is asked in the open workspace, for a person signed in to it. The
 *  workspace's own record stream refreshes it (its key names the kind); the
 *  slow read behind it is for a stream that is down. */
export function useRoomQuestions(): { room: RoomNow | undefined; readAt: number; failed: boolean; retry: () => void; reply: (card: RoomCard, r: RoomReply) => Promise<void> } {
  const { activeSlug: slug, activeOrg } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: roomKey(slug), queryFn: () => api.roomNow(slug), enabled: !!slug && roleSatisfies(activeOrg?.role, ["member"]), refetchInterval: 15_000 });
  const reply = async (card: RoomCard, r: RoomReply) => {
    try {
      await sendRoomReply(slug, card, r);
      toast.success(replyWords(card, r));
    } catch (e) {
      toast.error(errorSentence(e));
    } finally {
      await qc.invalidateQueries({ queryKey: roomKey(slug) });
    }
  };
  return { room: q.data, readAt: q.dataUpdatedAt, failed: q.isError && !q.data, retry: () => void qc.invalidateQueries({ queryKey: roomKey(slug) }), reply };
}

/** The minute an "Asked 3m ago" is counted in, and an expiry seen without a read. */
export function useTick(ms: number): number {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setTick(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return tick;
}
