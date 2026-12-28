// Who has to read a controlled document, and who has.
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { errorSentence, PersonSelect, useCan, usePersonName, useToast } from "@cobblr/platform-web";
import { X } from "lucide-react";
import type { DocumentView, ReaderRow } from "./api.js";
import { Badge, box, button, heading, moment, primary, useAct } from "./shared.js";

const STATE = { read: { tone: "good", say: "Read" }, again: { tone: "wait", say: "Has to read it again" }, unread: { tone: "wait", say: "Not read" } } as const;

export function Readers({ doc }: { doc: DocumentView }) {
  const act = useAct();
  const toast = useToast();
  const maySet = useCan("knowledge:set-readers");
  const mayRecord = useCan("knowledge:record-reading");
  const [choosing, setChoosing] = useState(false);
  const [recording, setRecording] = useState(false);
  const [who, setWho] = useState("");
  const entity = { kind: "knowledge:entry", id: doc.entry.id };
  const released = doc.entry.doc_status === "released";
  const record = useMutation({
    mutationFn: (reader: unknown) => act("knowledge:record-reading", entity, { reader, rev: doc.entry.rev }),
    onSuccess: (said) => {
      toast.success(said);
      setRecording(false);
      setWho("");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const done = doc.readers.filter((r) => r.state === "read").length;
  return (
    <section className={box} aria-label="Who reads it">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={heading}>Who reads it</span>
        {released && doc.readers.length > 0 && <span className="text-xs text-muted">{done} of {doc.readers.length} have read revision {doc.entry.rev}</span>}
      </div>
      {doc.read_by === "nobody" && !doc.also_read.length && <p className="mt-1 text-sm text-muted">Nobody has to read it.</p>}
      <ul className="mt-1 divide-y divide-line dark:divide-slate-700">
        {doc.readers.map((r) => <ReaderLine key={`${r.kind}:${r.id}`} r={r} released={released} />)}
        {doc.also_read.map((r) => <ReaderLine key={`${r.kind}:${r.id}`} r={r} released={released} />)}
      </ul>
      {choosing ? (
        <ChooseReaders doc={doc} onDone={() => setChoosing(false)} />
      ) : recording ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <PersonSelect value={who} onChange={(v) => setWho(v ?? "")} label="Who read it" className="input min-h-11" />
          <button type="button" className={primary} disabled={!who || record.isPending} onClick={() => record.mutate(who)}>They have read revision {doc.entry.rev}</button>
          <button type="button" className={button} onClick={() => setRecording(false)}>Cancel</button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          {maySet && <button type="button" className={button} onClick={() => setChoosing(true)}>Choose who reads it</button>}
          {mayRecord && released && <button type="button" className={button} onClick={() => setRecording(true)}>Record someone else's reading</button>}
        </div>
      )}
    </section>
  );
}

function ReaderLine({ r, released }: { r: ReaderRow; released: boolean }) {
  return (
    <li className="flex min-h-11 items-center justify-between gap-2 py-1 text-sm">
      <span className="min-w-0 break-words text-content dark:text-mortar-100">
        {r.name}
        {r.rev && <span className="block text-xs text-muted">Read revision {r.rev} on {moment(r.at)}</span>}
      </span>
      {released && <Badge tone={STATE[r.state].tone}>{STATE[r.state].say}</Badge>}
    </li>
  );
}

function ChooseReaders({ doc, onDone }: { doc: DocumentView; onDone: () => void }) {
  const act = useAct();
  const toast = useToast();
  const [by, setBy] = useState(doc.read_by);
  const [list, setList] = useState<Array<{ kind: string; id: string; name: string | null }>>(doc.read_by === "named" ? doc.readers : []);
  const save = useMutation({
    mutationFn: () => act("knowledge:set-readers", { kind: "knowledge:entry", id: doc.entry.id }, { read_by: by, ...(by === "named" ? { readers: list.map((r) => ({ kind: r.kind, id: r.id })) } : {}) }),
    onSuccess: (said) => {
      toast.success(said);
      onDone();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <div className="mt-2 space-y-2">
      <select aria-label="Who has to read it" className="input min-h-11 w-full" value={by} onChange={(e) => setBy(e.target.value as typeof by)}>
        <option value="nobody">Nobody has to</option>
        <option value="everyone">Everyone on the People list</option>
        <option value="named">These people</option>
      </select>
      {by === "named" && (
        <>
          <ul className="space-y-1">
            {list.map((r) => (
              <li key={`${r.kind}:${r.id}`} className="flex min-h-11 items-center justify-between gap-2 rounded border border-line pl-3 text-sm dark:border-slate-700">
                {r.name ? <span>{r.name}</span> : <PersonName id={r.id} />}
                <button type="button" title="Remove" aria-label="Remove" className="grid h-11 w-11 place-items-center text-muted hover:text-ember-500" onClick={() => setList(list.filter((x) => x !== r))}><X size={14} /></button>
              </li>
            ))}
          </ul>
          <PersonSelect value="" onChange={(v) => v && !list.some((r) => r.id === v) && setList([...list, { kind: "person", id: v, name: null }])} label="Add someone" className="input min-h-11 w-full" />
        </>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className={button} onClick={onDone}>Cancel</button>
        <button type="button" className={primary} disabled={save.isPending || (by === "named" && !list.length)} onClick={() => save.mutate()}>Save</button>
      </div>
    </div>
  );
}

function PersonName({ id }: { id: string }) {
  return <span>{usePersonName(id, true) ?? "…"}</span>;
}
