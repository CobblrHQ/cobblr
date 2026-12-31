// What a machine asks, on its own page (#10292): nothing at all when it asks
// nothing, and gone the moment it is answered anywhere.
import { Link } from "react-router-dom";
import { DEFAULT_STATION_ADDRESS } from "@cobblr/platform-contract/station-screen";
import { roomCards } from "../lib/room-screen";
import { useRoomQuestions, useTick } from "../lib/room-reply";
import { RoomQuestionCard } from "./RoomQuestionCard";

export function RecordRoomQuestions({ slug, recordId }: { slug: string; recordId: string }) {
  const { room, readAt, reply } = useRoomQuestions();
  const tick = useTick(5_000);
  if (!room) return null;
  const serverNow = tick + (Date.parse(room.now) - readAt);
  const all = roomCards(room, serverNow);
  const mine = all.filter((c) => c.type === "question" && c.question.subject?.id === recordId);
  if (mine.length === 0) return null;
  const ears = mine.find((c) => c.type === "question" && c.question.scan)?.id ?? null;
  return (
    <section className="space-y-3" aria-label="What this machine asks" data-testid="record-room-questions">
      {mine.map((c) => (
        <RoomQuestionCard key={`${c.id}:${c.revision}`} slug={slug} address={DEFAULT_STATION_ADDRESS} card={c} may={room.may} serverNow={serverNow} listens={c.id === ears} onReply={reply} />
      ))}
      {all.length > mine.length && <Link to="/room" className="inline-flex min-h-11 items-center text-sm text-accent underline">See everything being asked</Link>}
    </section>
  );
}
