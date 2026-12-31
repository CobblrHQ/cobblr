// What a printer's picture route answered: the picture with its age, or the reason there is none (#10297).
// The App Player's bridge and the farm card both read it here, so neither shows an old picture as a new one.
import {
  isPrinterPictureReason, noPrinterPicture, PICTURE_AGE_HEADER, PICTURE_SOURCE_HEADER, PICTURE_TAKEN_AT_HEADER, PRINTER_PICTURE_REASONS,
  type PrinterPictureReason,
} from "@cobblr/platform-contract/printer-picture";

export type PictureRead =
  | { blob: Blob; taken_at: string | null; age_sec: number | null; live: boolean }
  | { blob: null; reason: PrinterPictureReason };

/** Read an answer that is OK. Anything but a picture is a reason, never drawn. */
export async function readPictureAnswer(res: Response): Promise<PictureRead> {
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) {
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    return { blob: null, reason: isPrinterPictureReason(body?.code) ? body.code : "unavailable" };
  }
  const age = res.headers.get(PICTURE_AGE_HEADER);
  const age_sec = age !== null && /^\d+$/.test(age) ? Number(age) : null;
  const taken = res.headers.get(PICTURE_TAKEN_AT_HEADER);
  return { blob: await res.blob(), taken_at: taken && Number.isFinite(Date.parse(taken)) ? taken : null, age_sec, live: res.headers.get(PICTURE_SOURCE_HEADER) === "live" };
}

export { noPrinterPicture, PRINTER_PICTURE_REASONS };
