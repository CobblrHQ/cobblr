import type { DigifabBed, DigifabOutsidePrint } from "../../lib/api";

const HOW: Record<string, string> = { finished: "finished", failed: "failed", cancelled: "cancelled" };

/** What a printer's bed says on its card, in the words a person on the floor would use. PURE. */
export function bedLine(bed: DigifabBed | undefined): string | null {
  if (!bed) return null;
  if (bed.state === "printing") return "Bed: printing";
  if (bed.state === "needs_clearing") {
    const how = bed.ended_how ? HOW[bed.ended_how] : null;
    return `Bed: needs clearing${how ? `, print ${how}` : ""}${bed.sub_status ? `, ${bed.sub_status}` : ""}`;
  }
  const by = bed.confirmed_by === "camera" ? "the camera" : bed.confirmed_by === "person_via_assistant" ? `a person${bed.confirmed_via ? ` through ${bed.confirmed_via}` : ", through an assistant"}` : bed.confirmed_by === "person" ? `a person${bed.confirmed_via ? ` at ${bed.confirmed_via}` : ""}` : null;
  return `Bed: clear${by ? `, confirmed by ${by}` : ""}`;
}

/** The newest print's parts, in a line: "2 of 3 parts removed, 1 still there". PURE. */
export function partsLine(bed: DigifabBed | undefined): string | null {
  const parts = bed?.parts ?? [];
  if (!parts.length) return null;
  const whole = parts.find((p) => p.whole_plate);
  if (whole) return whole.outcome === "removed" ? "Plate removed" : whole.outcome === "still_there" ? "Plate still there" : "Plate: not known";
  const n = (o: string) => parts.filter((p) => p.outcome === o).length;
  const bits = [`${n("removed")} of ${parts.length} removed`];
  if (n("still_there")) bits.push(`${n("still_there")} still there`);
  if (n("unknown")) bits.push(`${n("unknown")} not known`);
  return bits.join(", ");
}

/** A print started outside the app, in a line: "Bracket v3, 42%, layer 120 of 300, 1 h 35 min left. Started outside <product>." PURE. */
export function outsidePrintLine(p: DigifabOutsidePrint | null | undefined, product: string): string | null {
  if (!p) return null;
  const bits: string[] = [p.file ?? "A print"];
  if (p.progress != null) bits.push(`${Math.round(p.progress)}%`);
  if (p.layer_num != null) bits.push(p.total_layers != null ? `layer ${p.layer_num} of ${p.total_layers}` : `layer ${p.layer_num}`);
  if (p.remaining_min != null && p.remaining_min > 0) bits.push(p.remaining_min >= 60 ? `${Math.floor(p.remaining_min / 60)} h ${p.remaining_min % 60} min left` : `${p.remaining_min} min left`);
  return `${bits.join(", ")}. Started outside ${product}.`;
}
