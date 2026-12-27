// Is this the opening of a file a machine reads: a sliced plate or a machine program? Shared Files reads large text for
// personal details and refuses what it cannot read. Such a file is not a document, by one rule at every door that takes one.

const COMMENT = /^\s*[;%(]/;
/** A code and its letter parameters, nothing else: "G1 X10 Y-2.5 ; wall". "M5 bolts" is not one. */
const COMMAND = /^\s*(?:N\d+\s*)?[GMT]\d+(?:\.\d+)?(?:\s*[A-Z](?:-?\d*\.?\d+)?(?![A-Za-z0-9]))*\s*(?:[;(*"].*)?$/i;
const OPENING = 4096;

/** `head` is the first bytes of the file (4 KB is read). Most of its lines have to be commands or comments: firmware has
 *  words of its own that are neither. */
export function opensAsMachineFile(name: string, head: Uint8Array): boolean {
  const text = Buffer.from(head.subarray(0, OPENING)).toString("latin1");
  if (/\.bgcode$/i.test(name)) return text.startsWith("GCDE");
  if (/\.gcode\.3mf$/i.test(name)) return text.startsWith("PK\u0003\u0004");
  if (!/\.(gcode|gco|g|nc|tap)$/i.test(name)) return false;
  const lines = text.replace(/^\u00ef\u00bb\u00bf/, "").split(/\r?\n/);
  if (head.length >= OPENING && lines.length > 1) lines.pop(); // cut off part way
  const said = lines.filter((l) => l.trim());
  return said.length > 0 && said.filter((l) => COMMENT.test(l) || COMMAND.test(l)).length > said.length * 0.7;
}
