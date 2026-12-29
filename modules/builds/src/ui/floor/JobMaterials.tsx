import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { errorSentence, NumberField, useCan, useRunAction, useToast } from "@cobblr/platform-web";
import type { Job } from "../api.js";
import { CARD, Field, SECONDARY } from "./parts.js";

export function JobMaterials({ job, refresh }: { job: Job; refresh: () => void }) {
  const [qty, setQty] = useState(Math.max(1, Math.floor(job.qty)));
  const mayBuild = useCan("builds:build-one");
  const toast = useToast();
  // PRESS-ARGS: this job supplies the recipe and its job id; the person supplies how many.
  const run = useRunAction();
  const save = useMutation({ mutationFn: async () => {
    const r = await run({ actionId: "builds:build-one", entityKind: "builds:build", entityId: job.build_id, args: { planned_id: job.id, qty } });
    const answer = r.result as { ok?: boolean; error?: string } | null;
    if (!r.ok || answer?.ok === false) throw new Error(answer?.error ?? "The material run could not be recorded.");
  }, onSuccess: refresh, onError: (e) => toast.error(errorSentence(e)) });
  if (!mayBuild) return null;
  return <section className={`${CARD} space-y-2`} aria-label="Material run">
    <h2 className="text-sm font-semibold">Material run</h2>
    <p className="text-xs text-muted">Record a build run against this job. It takes the build's materials from stock and records its output. Report good and scrap separately at each operation.</p>
    <Field label="Pieces in this run"><NumberField className="input" min={1} integer value={qty} onChange={setQty} label="Pieces in this run" /></Field>
    <button type="button" className={SECONDARY} disabled={save.isPending || qty < 1 || !!job.stopped} onClick={() => save.mutate()}>Record material run</button>
  </section>;
}
