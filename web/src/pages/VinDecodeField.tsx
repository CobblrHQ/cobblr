import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Undo2, Wand2 } from "lucide-react";
import { SavedMark, UnlockButton, useIdentityGuard, useSavedMark } from "@cobblr/platform-web";
import type { useFieldPresentation } from "../lib/useFieldPresentation";
import { api, type Asset, type PlatformFieldDef } from "../lib/api";
import { isShapeValidVin, planVinFill, type VinFill, type VinFillTarget } from "../lib/vin";

// ── Guarded-auto VIN decode ───────────────────────────────────────────────────
// Renders the "VIN" field (the relabeled serial_number) as a controlled input
// with guarded-auto decode: when the field holds a COMPLETE shape-valid VIN, it
// calls the identifier-decoder endpoint and FILLS ONLY EMPTY target fields
// (make/model/year/…), mapped BY ROLE/NAME (never by hardcoded id, so it serves
// any table with those fields). Fills are provenance-chipped, trivially
// undoable, and a manual "Decode" affordance stays for the on-paper case. It
// only renders when the field is labelled "VIN" (see the caller), so forms
// without a VIN field are untouched.

type VinStatus =
  | { kind: "idle" }
  | { kind: "decoding" }
  | { kind: "filled"; outcome: "hit" | "partial"; note?: string; fills: VinFill[] }
  | { kind: "no-fill"; outcome: "hit" | "partial"; note?: string }
  | { kind: "miss" }
  | { kind: "unavailable" };

const isBlankVal = (v: unknown): boolean => v === null || v === undefined || v === "";

export function VinDecodeField({
  a,
  fp,
  fieldDefs,
  slug,
  kind,
  onPatch,
}: {
  a: Asset;
  fp: ReturnType<typeof useFieldPresentation>;
  fieldDefs: PlatformFieldDef[];
  slug: string;
  /** The record's kind (an instance's own kind is fine), for the identity lock. */
  kind: string;
  onPatch: (patch: Partial<Asset>) => void;
}) {
  const [vin, setVin] = useState(a.serial_number ?? "");
  const [status, setStatus] = useState<VinStatus>({ kind: "idle" });
  useEffect(() => {
    setVin(a.serial_number ?? "");
  }, [a.serial_number]);

  const decode = useMutation({ mutationFn: (code: string) => api.decodeIdentifier(slug, code) });

  // Build the generic target set: native make/model + every plain declared
  // field. planVinFill decides which decoded key lands where, by role/name.
  function buildTargets(): VinFillTarget[] {
    const targets: VinFillTarget[] = [
      { id: "native:manufacturer", name: "manufacturer", label: fp.label("manufacturer", "Manufacturer"), empty: isBlankVal(a.manufacturer) },
      { id: "native:model", name: "model", label: fp.label("model", "Model"), empty: isBlankVal(a.model) },
    ];
    for (const d of fieldDefs) {
      if (d.type !== "text" && d.type !== "number") continue; // only plainly fillable fields
      if (d.name === "serial_number") continue; // never the VIN field itself
      targets.push({
        id: `meta:${d.name}`,
        name: d.name,
        label: d.display_label,
        empty: isBlankVal(a.metadata?.[d.name]),
        // A bundle-declared decode role (`decode:year`) targets this field
        // precisely; absent → planVinFill falls back to name matching.
        role: d.decode_role ?? null,
      });
    }
    return targets;
  }

  function fillsToPatch(fills: VinFill[], clear: boolean): Partial<Asset> {
    const patch: Partial<Asset> = {};
    let meta: Record<string, unknown> | null = null;
    for (const f of fills) {
      if (f.target.id === "native:manufacturer") patch.manufacturer = clear ? null : String(f.value);
      else if (f.target.id === "native:model") patch.model = clear ? null : String(f.value);
      else if (f.target.id.startsWith("meta:")) {
        meta = meta ?? { ...(a.metadata ?? {}) };
        meta[f.target.name] = clear ? "" : f.value;
      }
    }
    if (meta) patch.metadata = meta;
    return patch;
  }

  async function runDecode(code: string) {
    setStatus({ kind: "decoding" });
    try {
      const res = await decode.mutateAsync(code);
      if (res.outcome === "hit" || res.outcome === "partial") {
        const plan = planVinFill(res.fields, buildTargets());
        if (plan.length > 0) {
          onPatch(fillsToPatch(plan, false));
          setStatus({ kind: "filled", outcome: res.outcome, note: res.note, fills: plan });
        } else {
          setStatus({ kind: "no-fill", outcome: res.outcome, note: res.note });
        }
      } else if (res.outcome === "miss") {
        setStatus({ kind: "miss" });
      } else {
        setStatus({ kind: "unavailable" });
      }
    } catch {
      setStatus({ kind: "unavailable" });
    }
  }

  const guard = useIdentityGuard({ kind, recordId: a.id, field: "serial_number" }, { holdWhileAsking: true });
  const saved = useSavedMark(a.serial_number ?? "");
  const asking = useRef(false);
  const locked = guard?.locked ?? false;

  function commit() {
    // A locked VIN is never written: whatever got into the box is put back.
    if (guard?.locked) {
      setVin(a.serial_number ?? "");
      return;
    }
    const v = vin.trim().toUpperCase();
    if (v === (a.serial_number ?? "")) {
      guard?.lock();
      // Guarded-auto on a field with no lock: fire ONLY on a complete shape-valid VIN. onBlur is the debounce.
      if (!guard && isShapeValidVin(v)) void runDecode(v);
      return;
    }
    const write = () => {
      saved.willSave();
      onPatch({ serial_number: v || null });
      // Decode runs only for a change that was written.
      if (isShapeValidVin(v)) void runDecode(v);
    };
    if (!guard) return write();
    if (asking.current) return;
    asking.current = true;
    void guard.confirmChange(String(fp.label("serial_number", "VIN")), a.serial_number ?? "", v).then((ok) => {
      asking.current = false;
      guard.lock();
      if (ok) write();
      else setVin(a.serial_number ?? "");
    });
  }

  function undo() {
    if (status.kind !== "filled") return;
    onPatch(fillsToPatch(status.fills, true));
    setStatus({ kind: "idle" });
  }

  const shapeValid = isShapeValidVin(vin);
  const decoding = status.kind === "decoding";

  return (
    <label className="block min-w-0">
      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
        {fp.label("serial_number", "VIN")}
      </span>
      <div className="flex items-center gap-2">
        <input
          aria-label={fp.label("serial_number", "VIN")}
          readOnly={locked || undefined}
          value={vin}
          onChange={(e) => setVin(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          spellCheck={false}
          autoCapitalize="characters"
          // mono: a VIN, typed into an input
          className="input flex-1 font-mono tracking-wide"
          placeholder="17-character VIN"
        />
        {locked && guard && !guard.pending && <UnlockButton label={fp.label("serial_number", "VIN")} onUnlock={guard.unlock} />}
        <button
          type="button"
          disabled={!shapeValid || decoding}
          onClick={() => void runDecode(vin.trim().toUpperCase())}
          title={shapeValid ? "Decode this VIN" : "Enter a complete 17-character VIN"}
          className="shrink-0 inline-flex items-center gap-1 px-2 py-1.5 rounded text-xs font-medium bg-subtle dark:bg-slate-800 hover:bg-line dark:hover:bg-slate-700 disabled:opacity-40 transition"
        >
          {decoding ? <Loader2 size={12} className="animate-spin" /> : <Wand2 size={12} />}
          {decoding ? "Decoding…" : "Decode"}
        </button>
      </div>

      <SavedMark state={saved} label={fp.label("serial_number", "VIN")} onUndo={(was) => onPatch({ serial_number: was || null })} />
      {status.kind === "filled" && (
        <div className="mt-2 rounded-md border border-cobble-300/60 dark:border-cobble-800 bg-cobble-50/60 dark:bg-cobble-950/40 px-2.5 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-content dark:text-slate-300">
              Filled from VIN - double-check{status.outcome === "partial" ? " (partial match)" : ""}.
            </span>
            <button type="button" onClick={undo} className="inline-flex items-center gap-1 text-faint hover:text-ember-500 transition">
              <Undo2 size={11} /> undo
            </button>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {status.fills.map((f) => (
              <span
                key={f.target.id}
                className="inline-flex items-center gap-1 rounded-full bg-cobble-100 dark:bg-cobble-900/60 text-cobble-800 dark:text-cobble-200 px-2 py-0.5 text-[10px] font-medium"
              >
                {f.target.label}: {String(f.value)}
              </span>
            ))}
          </div>
          {status.note && <div className="mt-1 text-[10px] text-faint">{status.note}</div>}
        </div>
      )}
      {status.kind === "no-fill" && (
        <div className="mt-2 text-[11px] text-faint">
          Decoded, but every matching field is already filled. {status.note ?? ""}
        </div>
      )}
      {status.kind === "miss" && (
        <div className="mt-2 text-[11px] text-faint">Couldn&apos;t decode that VIN - check for typos.</div>
      )}
      {status.kind === "unavailable" && (
        <div className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">
          VIN service unavailable - try again in a moment.
        </div>
      )}
    </label>
  );
}
