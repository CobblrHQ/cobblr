// What a person is told when what they saved is already there.
//
// A unique column refused a write (Postgres 23505). Most create routes never
// looked for it, so a second catalog called "a" answered 500 and "Something
// went wrong on our side". The one place that turns it into words is the api's
// error handler (server.ts), so a route with a unique column needs no catch of
// its own; a route that can say more (which tag has the name) still does.
//
// The refusal names the kind of thing that is taken, never the value: the
// value may be one this person cannot see, and Postgres hands back the
// lowercased spelling, not what they typed.

/** The columns a person fills in themselves, and the word each is called by. */
const SAID: ReadonlyArray<[RegExp, string]> = [
  [/^(name|title|label|display_name|display_label)$/, "name"],
  [/^(address|slug)$/, "address"],
  [/^(serial|serial_code|serial_number)$/, "serial number"],
  [/^(prefix|code|number|key)$/, "$1"],
];

export interface AlreadyThere {
  code: "name_taken" | "already_there";
  message: string;
}

/** The columns a unique index is on, read out of "Key (lower(name))=(a) already exists." */
function columnsOf(detail: string): string[] {
  const key = /^Key \((.*?)\)=\(/s.exec(detail)?.[1] ?? "";
  // Words outside quotes: a json key ('assembly') and a default value are not columns.
  return key.replace(/'[^']*'/g, " ").match(/[a-z_][a-z0-9_]*/g) ?? [];
}

/** The refusal for a write a unique column turned away, or null for any other error. */
export function alreadyThere(err: unknown): AlreadyThere | null {
  const pg = (err ?? {}) as { code?: unknown; detail?: unknown };
  if (pg.code !== "23505") return null;
  const columns = columnsOf(typeof pg.detail === "string" ? pg.detail : "");
  for (const [re, said] of SAID) {
    const hit = columns.find((c) => re.test(c));
    if (!hit) continue;
    const word = said === "$1" ? hit : said;
    return { code: word === "name" ? "name_taken" : "already_there", message: `That ${word} is already used here. Choose another one.` };
  }
  return { code: "already_there", message: "That is already here, so it was not saved a second time. Reload to see it." };
}
