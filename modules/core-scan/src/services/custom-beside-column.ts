// A custom field that shares its name with one of the kind's own columns (a
// spool list's State beside inventory's built-in state) is the custom
// field's, wherever its value came from (#9875). The candidate's fields ride
// to the create as top-level extras; at the top level the module's own column
// checks "open" against active, draft and needs_review and refuses the whole
// filing, so an assistant could not file an opened spool. The value belongs in
// metadata, where the field's own choices read it. Decided from the kind's own
// field list, for every module, never by renaming the field.

/** Move each extras value that names a custom field off the create body's
 *  top level and into its metadata bag. Returns the names moved. */
export function moveCustomValuesOffColumns(a: {
  extras: Record<string, unknown>;
  body: Record<string, unknown>;
  bag: Record<string, unknown>;
  custom: ReadonlySet<string>;
}): string[] {
  const moved: string[] = [];
  for (const k of Object.keys(a.extras)) {
    if (k === "metadata" || !a.custom.has(k) || !(k in a.body) || a.body[k] !== a.extras[k]) continue;
    a.bag[k] = a.extras[k];
    delete a.body[k];
    moved.push(k);
  }
  return moved;
}
