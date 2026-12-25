import { useState } from "react";

/** What a group with no destination offers instead of a dead end: name a place,
 *  and the group files there (the apply route creates it). Without it a person
 *  with no locations had a plan whose every button was dimmed (UX-14). */
export function CreatePlaceInline({ busy, onCreate }: { busy: boolean; onCreate: (name: string) => void }) {
  const [name, setName] = useState("");
  const ready = name.trim().length > 0;
  return (
    <form
      className="mt-2 flex flex-wrap items-center gap-2"
      onSubmit={(e) => { e.preventDefault(); if (ready && !busy) onCreate(name.trim()); }}
    >
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={120}
        placeholder="Name a place, like Kitchen"
        aria-label="Name a place for this group"
        className="min-h-11 min-w-0 flex-1 basis-40 rounded border border-line bg-transparent px-2.5 text-sm text-content dark:border-slate-700"
      />
      <button
        type="submit"
        disabled={busy || !ready}
        className="min-h-11 rounded bg-cobble-600 px-3 text-sm font-medium text-white transition hover:bg-cobble-700 disabled:opacity-50"
      >
        Create it and file here
      </button>
    </form>
  );
}
