// Can this printer take this file? The kind of file its connection accepts, and
// the model and nozzle it was sliced for (print from your slicer, #10068). A
// thing the file or the printer does not say is not a reason to refuse.
import { withArticle } from "@cobblr/platform-contract/plural";
import type { SlicedFor, SlicerFileKind } from "./upload-file.js";

export interface FitPrinter {
  name: string;
  /** The connection's type: bambu, moonraker, octoprint, prusalink ... */
  connection_type: string;
  profile: { printer_model: string | null; nozzle_mm: number | null } | null;
}

const BAMBU = new Set(["bambu"]);
const BINARY_GCODE = new Set(["prusalink", "mock"]);

export function formatRefusal(kind: SlicerFileKind, p: FitPrinter): string | null {
  if (p.connection_type === "mock") return null;
  if (BAMBU.has(p.connection_type)) return kind === "gcode.3mf" ? null : `${p.name} is a Bambu printer and takes a sliced .gcode.3mf, not plain G-code.`;
  if (kind === "gcode.3mf") return `${p.name} cannot print a Bambu 3MF. Send G-code sliced for it.`;
  if (kind === "bgcode" && !BINARY_GCODE.has(p.connection_type)) return `${p.name} cannot print binary G-code. Turn binary G-code off in the slicer.`;
  return null;
}

const flat = (s: string) => s.toLowerCase().replace(/^original\s+/, "").replace(/[^a-z0-9]/g, "");

/** A slicer's model name ("Bambu Lab A1", "MK4S") against the profile's neutral id ("bambulab/a1"). */
export function sameModel(sliced: string, profile: string): boolean {
  const [vendor = "", model = ""] = profile.includes("/") ? profile.split("/", 2) : ["", profile];
  const s = flat(sliced).replace(/\d+nozzle$/, "");
  return s === flat(model) || s === flat(vendor + model) || s === flat(`${vendor.replace(/research$/i, "")}${model}`);
}

export function fitRefusal(kind: SlicerFileKind, sliced: SlicedFor, p: FitPrinter): string | null {
  const format = formatRefusal(kind, p);
  if (format) return format;
  const model = p.profile?.printer_model;
  if (model && sliced.printer_model && !sameModel(sliced.printer_model, model)) {
    return `This file was sliced for ${sliced.printer_model} and ${p.name} is ${model}. Slice it for ${p.name}, or start it from the job if the name is only written differently.`;
  }
  const nozzle = p.profile?.nozzle_mm;
  if (nozzle && sliced.nozzle_mm && Math.abs(nozzle - sliced.nozzle_mm) > 1e-6) {
    return `This file was sliced for ${withArticle(`${sliced.nozzle_mm} mm nozzle`)} and ${p.name} has ${nozzle} mm.`;
  }
  return null;
}
