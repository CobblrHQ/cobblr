// What type a dropped or linked file is, for a table's file intake. Pure, so
// the page reader and the intake share one answer.

const EXT_MIME: Record<string, string> = { stl: "model/stl", "3mf": "model/3mf", step: "model/step", stp: "model/step", obj: "model/obj", gcode: "text/x-gcode" };

/** A line's type, taking a 3D file's type from its name when the browser or
 *  the archive reader could say no more than "binary" (a .step never has one). */
export function lineMime(l: { mime_type?: string; filename: string }): string {
  const m = (l.mime_type ?? "").toLowerCase();
  if (m && m !== "application/octet-stream") return m;
  return EXT_MIME[(l.filename.split(".").pop() ?? "").toLowerCase()] ?? m;
}

/** Whether a file's type is one a list names: exactly, or by family (`image/*`). */
export function mimeMatches(mime: string | undefined, accept: readonly string[]): boolean {
  const m = (mime ?? "").toLowerCase();
  return !!m && accept.some((a) => {
    const w = a.toLowerCase();
    return w.endsWith("/*") ? m.startsWith(w.slice(0, -1)) : w === m;
  });
}

