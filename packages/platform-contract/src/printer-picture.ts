// A printer's picture as an app is handed it (#10297): the picture always with the time it was taken, or the one
// reason there is none. The reasons are a closed list, shared by the route that answers, the floor an app reads
// and the App Player, so an app can name every case and none is invented on the way.

export const PRINTER_PICTURE_REASONS = {
  no_camera: "This printer has no camera.",
  needs_setup: "This printer's camera is not set up yet.",
  camera_off: "The camera is off or did not answer, and no earlier picture is kept.",
  printer_off: "The printer is off or out of contact, and no earlier picture is kept.",
  detector: "Another failure detector holds this printer's camera.",
  no_printer: "That printer is not in this workspace.",
  no_access: "This person may not see the camera.",
  unavailable: "The picture could not be read just now.",
} as const;
export type PrinterPictureReason = keyof typeof PRINTER_PICTURE_REASONS;

export function isPrinterPictureReason(v: unknown): v is PrinterPictureReason {
  return typeof v === "string" && Object.hasOwn(PRINTER_PICTURE_REASONS, v);
}

/** The headers that travel with a picture. The age is the server's own count: a wall tablet's clock can be wrong. */
export const PICTURE_TAKEN_AT_HEADER = "X-Cobblr-Taken-At";
export const PICTURE_AGE_HEADER = "X-Cobblr-Age-Sec";
/** "live" when the camera gave it for this ask, "kept" when it is the last one that was taken. */
export const PICTURE_SOURCE_HEADER = "X-Cobblr-Picture";

/** What an app reads: the picture with its time, or null with its reason. */
export type PrinterPicture =
  | { dataUrl: string; taken_at: string | null; age_sec: number | null; live: boolean; reason: null; message: null }
  | { dataUrl: null; taken_at: null; age_sec: null; live: false; reason: PrinterPictureReason; message: string };

export function noPrinterPicture(reason: PrinterPictureReason): PrinterPicture {
  return { dataUrl: null, taken_at: null, age_sec: null, live: false, reason, message: PRINTER_PICTURE_REASONS[reason] };
}

/** The oldest picture handed to an app that asks for the picture alone, with no room for its time: it can't say how
 *  old it is, so it is never given an old one. */
export const PICTURE_ALONE_MAX_AGE_SEC = 120;
