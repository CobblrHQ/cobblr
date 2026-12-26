import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Modal, useToast, errorSentence, useMayDelete, useConfirm, RecordActionItem } from "@cobblr/platform-web";
import { useProjects } from "./context";

type Choice = "delete" | "keep";

function ProjectTaskChoice({ count, noun, onChoose }: { count: number; noun: string; onChoose: (choice: Choice | null) => void }) {
  return <Modal open onClose={() => onChoose(null)} title={`This ${noun} has ${count} open ${count === 1 ? "task" : "tasks"}`}>
    <p>Delete the tasks too, or keep them in your task list?</p>
    <div className="mt-4 flex flex-wrap gap-2">
      <button type="button" className="btn min-h-11" onClick={() => onChoose("delete")}>Delete the tasks too</button>
      <button type="button" className="btn min-h-11" onClick={() => onChoose("keep")}>Keep the tasks</button>
      <button type="button" className="btn min-h-11" onClick={() => onChoose(null)}>Cancel</button>
    </div>
  </Modal>;
}

export function useProjectDeletion() {
  const { api, noun } = useProjects();
  const [count, setCount] = useState<number | null>(null);
  const answer = useRef<((choice: Choice | null) => void) | null>(null);
  useEffect(() => () => { answer.current?.(null); }, []);
  const choose = (choice: Choice | null) => { const resolve = answer.current; answer.current = null; setCount(null); resolve?.(choice); };
  return {
    dialog: count === null ? null : <ProjectTaskChoice count={count} noun={noun} onChoose={choose} />,
    remove: async (id: string): Promise<boolean> => {
      try { await api.deleteProject(id); return true; }
      catch (e) {
        const refusal = e as { code?: string; details?: { open_tasks?: number } };
        if (refusal.code !== "choose_what_happens_to_tasks") throw e;
        const choice = await new Promise<Choice | null>((resolve) => { answer.current = resolve; setCount(refusal.details?.open_tasks ?? 0); });
        if (choice === null) return false;
        await api.deleteProject(id, choice);
        return true;
      }
    },
  };
}

export function ProjectDeleteButton({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const { entityKind, noun } = useProjects();
  const mayDelete = useMayDelete(entityKind);
  const deletion = useProjectDeletion();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: async () => (await confirm({ title: `Delete this ${noun}?`, message: "You can Undo from Recently deleted for 30 days.", destructive: true })) ? deletion.remove(id) : false,
    onSuccess: (deleted: boolean) => { if (deleted) { void qc.invalidateQueries(); onDeleted(); } },
    onError: (e: unknown) => toast.error(errorSentence(e)),
  });
  return <>
    {mayDelete && <RecordActionItem id="projects:delete-project" action="projects:delete-project" group="plan" label={`Delete ${noun}`} description={`Delete this ${noun} and choose what happens to its tasks.`}>
      <button type="button" className="btn min-h-11" disabled={remove.isPending} onClick={() => remove.mutate()}>Delete {noun}</button>
    </RecordActionItem>}
    {deletion.dialog}
  </>;
}
