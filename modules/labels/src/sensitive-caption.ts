// A sticker is too small for a banner strip, so a labelled record's sticker
// opens its caption with the label's name: "CUI | Bracket drawing".

export interface Captioned {
  description: string;
  /** The names of the sensitivity labels on the record, when it has any. */
  sensitivity?: string | null;
}

export const captionOnPaper = (it: Captioned): string => (it.sensitivity ? `${it.sensitivity} | ${it.description}` : it.description);

/** Every row with the label names its record carries. */
export function withSensitivity<R extends { entity_id: string }>(rows: readonly R[], labels: ReadonlyMap<string, ReadonlyArray<{ name: string }>>): Array<R & { sensitivity: string | null }> {
  return rows.map((r) => ({ ...r, sensitivity: labels.get(r.entity_id)?.map((l) => l.name).join(", ") || null }));
}
