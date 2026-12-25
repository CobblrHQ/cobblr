/** What "Where is it?" says. The api answers with the places up from the thing
 *  (`path`, nearest first) and whether a light was lit; a person asking where
 *  something is wants the first, and the second only when it happened. */
export type WhereAnswer = { placed: boolean; text: string; lit: boolean };

export function whereAnswer(r: { requested: boolean; path?: Array<{ name: string | null }> }): WhereAnswer {
  const names = (r.path ?? []).map((s) => s.name).filter((n): n is string => !!n);
  if (!names.length) return { placed: false, text: "Not placed yet.", lit: false };
  return { placed: true, text: `It is in ${names.join(", in ")}.`, lit: r.requested };
}
