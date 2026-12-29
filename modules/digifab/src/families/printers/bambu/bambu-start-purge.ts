// Set how much a Bambu print purges, in the start G-code the file carries. The printer has no setting for it: Bambu's
// start G-code pushes 50 + 50 + 5 mm of filament through the nozzle over the chute before every print, and the amount
// is only in the file. Cobblr edits that one block when it sends the file, so nobody has to change it on the screen.
// Anything it does not recognise is left byte for byte as it was (Bambu's own purge) and says so.
import { deviceProtocolMd5, NotApprovedError } from "@cobblr/platform-contract/approved-crypto";
import { unzipSync, zipSync, type Zippable } from "fflate";
import { zipUnpacksWithin } from "@cobblr/platform-contract/zip-capped";
import { FULL_PURGE_MM } from "./bambu-purge.js";

const rx = (src: string) => new RegExp(`^(?:${src})$`);
/** Bambu's start purge, as Bambu Studio writes it. Progress lines (M73) may sit between its lines. */
const BLOB = ["G92 E0", "G1 E50 F200", "M400", "M104 S\\d+", "G92 E0", "G1 E50 F200", "M400", "M106 P1 S255", "G92 E0", "G1 E5 F300"].map(rx);
// Bambu's front line, 0.4 mm nozzle (Bambu Studio) or 0.6 mm (OrcaSlicer): the prime line along the front of the plate.
const LINE = [
  "G1 X18\\.0 Y1\\.0 Z0\\.8 F18000;Move to start position", "M109 S\\d+", "G1 Z0\\.2", "G0 E2 F300", "G0 X240 E[\\d.]+ F[\\d.]+", "G0 Y1[15] E[\\d.]+ F[\\d.]+",
  "G0 X239\\.5", "G0 E0\\.2", "G0 Y1\\.5 E[\\d.]+", "G0 X18 E[\\d.]+ F[\\d.]+", "M400",
].map(rx);
// The end wipe: Bambu leaves the hot nozzle beside the chute, where it drools.
const END = ["G1 X100 F12000 ; wipe", "M621 S255", "M104 S0 ; turn off hotend"].map(rx);
// One line two thirds of the bed wide (X18 to X189), E scaled from Bambu's 15 mm over 222 mm.
const HALF_X = 189;
const HALF_E = Math.round((15 * 171 / 222) * 100) / 100;
const STANDBY = 150;
const CHUTE_SHORT = ["G0 E6 F300 ; puts back the end's 5 mm tip pull and 1 mm of pull-back", "G0 E3 F150 ; a little new plastic; the line on the plate does the priming"];
const CHUTE = [
  "G1 Z5 F1200 ; prime over the chute, not on the plate, so the plate stays clear for the next print", "G1 X54 Y245 F18000", "G1 Y265 F6000 ; over the chute (where Bambu's own blob goes)",
  "G0 E8 F300 ; puts back the end's 5 mm tip pull and 1 mm of pull-back", "G0 E17 F150 ; prime into the chute", "M400", "G1 X65 Y264 F6000", "G1 X100 F6000 ; wipe on the brush", "G1 X70 F15000", "G1 X100 F5000",
  "G1 X128 Y128 F18000", "G1 Z0.8 F1200", "M400",
];
const cool = (t: number) => [
  "G1 X54 Y265 F12000 ; over the chute", "M83", "G1 E2 F1200 ; tip forming: short quick push", "G1 E-5 F3600 ; then a fast pull: snaps the string, pulls the melt up so it cannot drool", "M400", "M104 S0", "M106 P1 S255 ; part fan on",
  `M109 S${t - 60} ; 60 C under print temperature: solid enough not to ooze, soft enough to wipe`, "G1 X65 Y264 F6000", "G1 X100 F6000 ; wipe on the brush", "G1 X70 F15000", "G1 X100 F5000", "M106 P1 S0",
];

export type PurgeEdit =
  | { ok: true; gcode: string; edited: boolean }
  | { ok: false; why: string };

/** Replace the one block `want` matches (progress lines may sit between its lines, and are kept), or null when it is not there exactly once. */
function swap(lines: string[], want: RegExp[], make: (got: string[]) => string[]): string[] | null {
  const found: Array<{ i: number; j: number; got: string[]; keep: string[] }> = [];
  for (let i = 0; i < lines.length; i++) {
    const got: string[] = [];
    const keep: string[] = [];
    let j = i;
    while (j < lines.length && got.length < want.length) {
      const l = lines[j]!;
      if (got.length && l.startsWith("M73 ")) keep.push(l);
      else if (want[got.length]!.test(l.trim())) got.push(l.trim());
      else break;
      j++;
    }
    if (got.length === want.length) found.push({ i, j, got, keep });
  }
  if (found.length !== 1) return null;
  const f = found[0]!;
  return [...lines.slice(0, f.i), ...make(f.got), ...f.keep, ...lines.slice(f.j)];
}

/** With no blob there is nothing to flush, so the nozzle waits at a 150 C standby instead of 250: the hot spells only let it drool over the chute. Null unless it finds exactly the five temperature lines. */
function standby(lines: string[]): string[] | null {
  let end = lines.findIndex((l) => l.startsWith(";===== nozzle load line") || l.startsWith("G1 X18.0 Y1.0 Z0.8"));
  if (end < 0) end = lines.length;
  let n = 0;
  const out = lines.map((l, i) => {
    const t = l.trim();
    if (i < end && /^(?:M104 S\d+ ;set extruder temp|M104 S\d+ ; set extrude temp earlier, to reduce wait time)$/.test(t)) { n++; return `M104 S${STANDBY} ; standby, not print temperature: nothing to flush, so nothing to drool`; }
    if (i < end && l === t && /^M109 S(?:250 ;set nozzle to common flush temp|\d+ ; drop nozzle temp, make filament shink a bit|\d+)$/.test(t)) { n++; return `M109 S${STANDBY} ; stays at standby (Bambu: ${t.split(";")[0]!.trim()})`; }
    return l;
  });
  return n === 5 ? out : null;
}

/** The G-code with its start purge at `mm`: the purge block, the prime line and the end wipe, edited together as one tested set for a P1P printing one filament. 105 (Bambu's own amount) changes nothing. Pure. */
export function setStartPurge(gcode: string, mm: number): PurgeEdit {
  if (!Number.isFinite(mm) || mm < 0 || mm > FULL_PURGE_MM) return { ok: false, why: `${mm} mm is not an amount Cobblr will purge` };
  if (mm === FULL_PURGE_MM) return { ok: true, gcode, edited: false };
  const unknown: PurgeEdit = { ok: false, why: "the file's start G-code is not one Cobblr knows how to adjust" };
  if (/^; printer_model = (.*)$/m.exec(gcode)?.[1]?.trim() !== "Bambu Lab P1P") return { ok: false, why: "the file was not sliced for a P1P" };
  if (new Set(gcode.match(/^[ \t]*T\d{1,2}[ \t]*$/gm)?.map((l) => l.trim()) ?? []).size !== 1) return { ok: false, why: "the file does not use exactly one filament, so it needs Bambu's own purge" };
  const a = gcode.indexOf(";===== prepare print temperature and material ==");
  if (a < 0) return unknown;
  let b = gcode.indexOf("; MACHINE_START_GCODE_END", a);
  if (b < 0) b = gcode.indexOf("; filament start gcode", a);
  if (b < 0) return unknown;
  const nozzle = /^; nozzle_temperature = (\d+)/m.exec(gcode)?.[1];
  if (!nozzle) return unknown;
  let L: string[] | null = gcode.slice(a, b).split("\n");
  L = swap(L, BLOB, (g) => (mm > 0 ? ["G92 E0", `G1 E${mm} F200 ; purge for a colour change`, "M400", g[3]!, "M106 P1 S255"] : ["M400 ; no blob (was 50 + 50 + 5 mm); the wipe below still cleans the nozzle", "M106 P1 S255"]));
  if (L && mm === 0) L = standby(L);
  if (!L) return unknown;
  L = swap(L, LINE, (g) => {
    const f = /F[\d.]+/.exec(g[4]!)![0];
    return [
      "G1 Z5 F1200 ; heat and a short prime over the chute, then one priming line, two thirds of the bed", ...CHUTE.slice(1, 3), `${g[1]} ; heat up over the chute, so the drool lands there`, ...CHUTE_SHORT, ...CHUTE.slice(5, -3),
      g[0]!, g[2]!, g[3]!, `G0 X${HALF_X} E${HALF_E} ${f} ; one line, two thirds of the bed, no return`, "M400",
    ];
  });
  if (!L) return unknown;
  const E = swap(gcode.slice(b).split("\n"), END, (g) => [g[0]!, g[1]!, ...cool(Number(nozzle)), "M104 S0 ; turn off hotend (already off above)"]);
  if (!E) return unknown;
  return { ok: true, gcode: gcode.slice(0, a) + L.join("\n") + E.join("\n"), edited: true };
}

/** A sliced plate and its previews, unpacked: far past any real one. */
const UNPACKED_MAX_BYTES = 768 * 1024 * 1024;

const md5 = (b: Uint8Array) => deviceProtocolMd5(b, "This printer's file").toUpperCase();

export type ThreeMfEdit =
  | { ok: true; bytes: Uint8Array; edited: boolean }
  | { ok: false; why: string };

/** A sliced .3mf with its start purge at `mm`, its G-code checksum rewritten to match. Pure; never throws. */
export function setStartPurgeIn3mf(bytes: Uint8Array, mm: number, unpackedMax = UNPACKED_MAX_BYTES): ThreeMfEdit {
  if (mm === FULL_PURGE_MM) return { ok: true, bytes, edited: false };
  if (!zipUnpacksWithin(bytes, unpackedMax)) return { ok: false, why: "the file unpacks to more than Cobblr opens" };
  try {
    return withStartPurge(bytes, mm);
  } catch (e) {
    if (e instanceof NotApprovedError) return { ok: false, why: "its checksum is MD5, which FIPS mode does not allow" };
    throw e;
  }
}

function withStartPurge(bytes: Uint8Array, mm: number): ThreeMfEdit {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(bytes); } catch { return { ok: false, why: "the file is not a readable .3mf" }; }
  const plates = Object.keys(files).filter((n) => /^Metadata\/plate_\d+\.gcode$/.test(n));
  if (plates.length !== 1) return { ok: false, why: `the file has ${plates.length} sliced plates, so Cobblr cannot tell which to adjust` };
  const name = plates[0]!;
  const old = files[name]!;
  const sum = files[`${name}.md5`];
  if (sum && new TextDecoder().decode(sum).trim().toUpperCase() !== md5(old)) return { ok: false, why: "the file's own checksum is wrong" };
  const edit = setStartPurge(new TextDecoder().decode(old), mm);
  if (!edit.ok) return edit;
  if (!edit.edited) return { ok: true, bytes, edited: false };
  const next = new TextEncoder().encode(edit.gcode);
  const out: Zippable = {};
  for (const [n, data] of Object.entries(files)) out[n] = n === name ? next : n === `${name}.md5` ? new TextEncoder().encode(md5(next)) : data;
  return { ok: true, bytes: zipSync(out), edited: true };
}
