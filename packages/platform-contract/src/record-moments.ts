// Named moments in a record's life ("since the last ... "), which a module
// registers for a kind of record it knows something about. A read of dated
// entries takes one as `since`, and the record's page offers the ones that have
// happened.

export interface RecordMoment {
  /** `<module>:<name>`: offered only where that module is turned on. */
  id: string;
  /** The module's own kind it is about. */
  kind: string;
  label: string;
  /** When it last happened to this record, or null when it has not. */
  at(orgId: string, recordId: string): Promise<Date | null>;
}

const moments = new Map<string, RecordMoment>();

export function registerRecordMoment(moment: RecordMoment): void {
  moments.set(moment.id, moment);
}

export function recordMomentsFor(kinds: readonly string[]): RecordMoment[] {
  return [...moments.values()].filter((m) => kinds.includes(m.kind));
}
