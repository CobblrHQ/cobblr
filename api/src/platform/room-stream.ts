// "The room's questions changed", told to every screen that shows them the
// moment it happens (#10292): a paired screen by its own stream, an open
// Cobblr tab by the workspace's record stream it already has. Only that
// something changed is said; each screen reads what it may see. In-process,
// as the other streams are: a screen also asks every few seconds, so one
// served by another process is never more than that behind.
import { ROOM_QUESTION_KIND } from "@cobblr/platform-contract/room-question-rules";
import { announceRecordChange } from "./record-stream.js";

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

export function onRoomChange(orgId: string, fn: Listener): () => void {
  let set = listeners.get(orgId);
  if (!set) listeners.set(orgId, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) listeners.delete(orgId);
  };
}

export function announceRoomChange(orgId: string, questionId: string): void {
  for (const fn of [...(listeners.get(orgId) ?? [])]) {
    try {
      fn();
    } catch {
      // One closed screen must not stop the others hearing it.
    }
  }
  announceRecordChange(orgId, { kind: ROOM_QUESTION_KIND, id: questionId });
}
