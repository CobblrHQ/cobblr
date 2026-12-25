// Why a Bambu print failed, in the printer's own words: what its report says, kept short for a message.
// A cancel at the printer or the app reads as a failed print with error 0300-400C; any other error is named by
// its code (the one the printer shows on its own screen and in Bambu's own list), with the printer's own text
// when it sends one.

import { CANCELLED_ERROR } from "./bambu-report.js";

const hex8 = (n: number) => {
  const h = n.toString(16).toUpperCase().padStart(8, "0");
  return `${h.slice(0, 4)}-${h.slice(4)}`;
};

/** PURE. The reason a failed print gives, or null when the report says nothing. */
export function failureReasonOf(report: Record<string, unknown> | null | undefined): string | null {
  if (!report) return null;
  const code = Number(report.print_error);
  const said = typeof report.fail_reason === "string" && report.fail_reason.trim() && report.fail_reason.trim() !== "0" ? report.fail_reason.trim().slice(0, 120) : null;
  if (Number.isFinite(code) && code === CANCELLED_ERROR) return "cancelled at the printer";
  if (Number.isFinite(code) && code > 0) return said ? `${said} (printer error ${hex8(code)})` : `the printer reported error ${hex8(code)}`;
  return said;
}
