// /room: every question waiting in the workspace (#10292), with the same
// answers as the wall and the notification. A notification opens it at its
// own question; one answered elsewhere meanwhile says so.
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { QueryError, usePageTitle } from "@cobblr/platform-web";
import { DEFAULT_STATION_ADDRESS } from "@cobblr/platform-contract/station-screen";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { RoomQuestionCard } from "../components/RoomQuestionCard";
import { roomCards } from "../lib/room-screen";
import { useRoomQuestions, useTick } from "../lib/room-reply";

export function RoomPage() {
  usePageTitle("Questions from the machines");
  const { activeSlug: slug } = useActiveOrg();
  const { room, readAt, failed, retry, reply } = useRoomQuestions();
  const { hash } = useLocation();
  const tick = useTick(5_000);
  const asked = /^#question-(.+)$/.exec(hash)?.[1] ?? null;
  const serverNow = room ? tick + (Date.parse(room.now) - readAt) : tick;
  const cards = roomCards(room, serverNow);
  const there = !asked || cards.some((c) => c.id === asked);
  const [saw, setSaw] = useState(false);
  useEffect(() => {
    if (!asked || saw || !there || !room) return;
    setSaw(true);
    document.getElementById(`question-${asked}`)?.scrollIntoView?.({ block: "center" });
  }, [asked, saw, there, room]);
  const ears = cards.find((c) => c.type === "question" && c.question.scan)?.id ?? null;

  return (
    <div className="mx-auto max-w-3xl space-y-4" data-testid="room-page">
      <h1 className="text-xl font-semibold">Questions from the machines</h1>
      {failed ? (
        <QueryError what="what is being asked" onRetry={retry} />
      ) : !room ? (
        <p role="status" className="text-muted">Loading what is being asked…</p>
      ) : (
        <>
          {!there && <p role="status" className="rounded-xl border border-line p-3 text-sm dark:border-slate-700" data-testid="room-question-over">That question is closed: it was answered, taken back or ran out of time.</p>}
          {cards.length === 0 && there && <p className="text-muted">Nothing is being asked right now. A machine's question shows here, on the machine's own page and on a screen in the printer room.</p>}
          {cards.map((c) => (
            <RoomQuestionCard key={`${c.id}:${c.revision}`} slug={slug} address={DEFAULT_STATION_ADDRESS} card={c} may={room.may} serverNow={serverNow} listens={c.id === ears} onReply={reply} />
          ))}
        </>
      )}
    </div>
  );
}
