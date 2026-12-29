// Whether a filed scan is part of an assistant's own making of a record
// (#10085): filed through the same token, as the record was made. A person's
// scan that points at the record is them using it.

export interface Intake {
  /** The token asking to take the record back. */
  tokenId: string | null;
  /** The end of the record's making. */
  until: Date;
}

export function isOfTheIntake(item: { suggested_metadata?: unknown }, intake: Intake): boolean {
  const filed = (item.suggested_metadata as { filed_by?: { token?: unknown; at?: unknown } } | null | undefined)?.filed_by;
  if (!intake.tokenId || filed?.token !== intake.tokenId || typeof filed.at !== "string") return false;
  return Date.parse(filed.at) <= intake.until.getTime();
}
