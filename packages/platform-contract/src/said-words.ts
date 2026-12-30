/** The words of a value, in any script: what a lookup compares. A point or a
 *  comma between two digits stays inside its word ("0.1uf"). */
export function wordsOf(s: string): string[] {
  return s.toLowerCase().split(/(?:[^\p{L}\p{M}\p{N}'.,]|(?<!\p{N})[.,]|[.,](?!\p{N}))+/u).filter(Boolean);
}
