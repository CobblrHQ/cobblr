// What a search of changes and item revisions reads: one list for the page, the
// record list and the assistant.
export const CHANGE_SEARCH = { text: ["title", "reason"] } as const;
export const REVISION_SEARCH = { text: ["part_name", "rev", "notes"] } as const;
