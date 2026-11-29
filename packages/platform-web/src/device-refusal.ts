// What a browser or device refusal means, said to the person (#9795).
//
// A camera blocked or held by another app, a printer chooser closed, a
// Bluetooth printer gone out of range, a serial port another tab holds: the
// browser says so with a DOMException whose NAME is the meaning and whose
// message is for developers ("NotReadableError: Could not start video
// source"). Pages showed that text raw, or wrote their own reader that said
// what failed but not what to do. One reader, worded per door, so every page
// says the same thing and the next step.

export type DeviceDoor = "camera" | "bluetooth" | "serial" | "usb" | "nfc" | "file" | "clipboard" | "location";

const THING: Record<DeviceDoor, string> = {
  camera: "the camera",
  bluetooth: "Bluetooth",
  serial: "the serial port",
  usb: "the USB device",
  nfc: "NFC",
  file: "the file",
  clipboard: "the clipboard",
  location: "your location",
};

/** What each door says when the browser refuses it outright. */
const NOT_ALLOWED: Record<DeviceDoor, string> = {
  camera: "The camera is blocked for this site. Allow the camera in the browser's site settings, then try again.",
  bluetooth: "Bluetooth is blocked for this site. Allow Bluetooth in the browser's site settings, then try again.",
  serial: "The serial port is blocked for this site. Allow serial ports in the browser's site settings, then try again.",
  usb: "USB devices are blocked for this site. Allow them in the browser's site settings, then try again.",
  nfc: "NFC is blocked for this site. Allow NFC in the browser's site settings, then try again.",
  file: "The browser would not let this page read the file. Choose it again from your files.",
  clipboard: "The browser would not let this page read the clipboard. Paste with the keyboard or the paste menu instead.",
  location: "Your location is blocked for this site. Allow location in the browser's site settings, then try again.",
};

const NOT_FOUND: Record<DeviceDoor, string> = {
  camera: "No camera was found on this device. Choose a photo from your files instead.",
  bluetooth: "No printer answered. Turn it on, bring it close, and try again.",
  serial: "No serial port was found. Plug the printer in or pair it, then try again.",
  usb: "No USB device was found. Plug it in, then try again.",
  nfc: "No tag was found. Hold the tag still against the back of your phone and try again.",
  file: "The file is no longer there. Choose it again from your files.",
  clipboard: "There is nothing on the clipboard to paste.",
  location: "Your location could not be found. Try again outside or near a window.",
};

const NOT_READABLE: Record<DeviceDoor, string> = {
  camera: "Another app is using the camera. Close it, then try again.",
  bluetooth: "The printer stopped answering. Turn it off and on, bring it close, and try again.",
  serial: "The serial port could not be read. Unplug the printer and plug it back in, then try again.",
  usb: "The USB device could not be read. Unplug it and plug it back in, then try again.",
  nfc: "The tag could not be read. Hold it still against your phone and try again.",
  file: "The file could not be read. It may still be downloading or be in a format the browser cannot open; choose it again or pick another.",
  clipboard: "The clipboard could not be read. Paste with the keyboard instead.",
  location: "Your location could not be read. Try again in a moment.",
};

const NOT_SUPPORTED: Record<DeviceDoor, string> = {
  camera: "This browser offers no camera here. Choose a photo from your files instead.",
  bluetooth: "This browser cannot reach Bluetooth printers. Use Chrome or Edge on a computer or an Android phone.",
  serial: "This browser cannot reach serial ports. Use Chrome or Edge on a computer.",
  usb: "This browser cannot reach USB devices. Use Chrome or Edge on a computer.",
  nfc: "This phone or browser cannot use NFC. Turn NFC on, or use Chrome on an Android phone.",
  file: "This kind of file cannot be opened here. Choose a picture, a PDF or another file this page takes.",
  clipboard: "This browser does not let pages read the clipboard. Paste with the keyboard instead.",
  location: "This browser cannot share your location.",
};

const IN_USE: Partial<Record<DeviceDoor, string>> = {
  serial: "The printer's port is already in use, by another tab or app. Close it there, then try again.",
  usb: "The USB device is already in use, by another tab or app. Close it there, then try again.",
  bluetooth: "The printer is busy with another connection. Disconnect it there, then try again.",
  camera: "The camera is still starting. Try again in a moment.",
};

const FALLBACK: Record<DeviceDoor, string> = {
  camera: "The camera could not start. Close any other app using it, then try again.",
  bluetooth: "The printer could not be reached over Bluetooth. Turn it on, bring it close, and try again.",
  serial: "The printer could not be reached over its serial port. Check it is plugged in or paired, then try again.",
  usb: "The USB device could not be reached. Check it is plugged in, then try again.",
  nfc: "The tag could not be used. Check that NFC is on and the tag is writable, then try again.",
  file: "The file could not be opened. Choose it again, or pick another.",
  clipboard: "The clipboard could not be read. Paste with the keyboard instead.",
  location: "Your location could not be found. Try again in a moment.",
};

const DOM_NAMES = new Set([
  "NotAllowedError", "NotFoundError", "NotReadableError", "NotSupportedError", "SecurityError",
  "NetworkError", "InvalidStateError", "AbortError", "OverconstrainedError", "TimeoutError",
]);

function errorName(err: unknown): string | null {
  if (!err || typeof err !== "object" || !("name" in err)) return null;
  const name = (err as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

/** An error this app threw with its own sentence (an Error, or a subclass
 *  such as NoCameraHere). A TypeError, RangeError or ReferenceError is a
 *  program's mistake whose text is for developers, never a sentence. */
function ownSentence(err: unknown): err is Error {
  // failure-text-ok: this is deviceRefusal: it reads the text to decide whether it is the app's own sentence.
  if (!(err instanceof Error) || !err.message.trim()) return false;
  return !(err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError);
}

/** A chooser the person closed, or a request they stopped: nothing to say. */
function cancelled(name: string | null, message: string): boolean {
  if (name === "AbortError") return true;
  return /cancell?ed|No device selected|No port selected|User cancelled|The user aborted/i.test(message);
}

/** The sentence a page shows when `door` refused, or null when the person
 *  cancelled and there is nothing to say. Our own errors (a plain Error this
 *  app threw with its own sentence) pass through as written. */
export function deviceRefusal(err: unknown, door: DeviceDoor): string | null {
  const name = errorName(err);
  // failure-text-ok: this is deviceRefusal: it reads the text to decide whether it is the app's own sentence.
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (cancelled(name, message)) return null;
  const fromBrowser = (typeof DOMException !== "undefined" && err instanceof DOMException) || (name !== null && DOM_NAMES.has(name));
  if (!fromBrowser) {
    return ownSentence(err) ? message : FALLBACK[door];
  }
  switch (name) {
    case "NotAllowedError":
      return NOT_ALLOWED[door];
    case "SecurityError":
      return `This page cannot use ${THING[door]} from here. Open it at its https address, then try again.`;
    case "NotFoundError":
      return NOT_FOUND[door];
    case "NotReadableError":
      return NOT_READABLE[door];
    case "NotSupportedError":
      return NOT_SUPPORTED[door];
    case "NetworkError":
    case "TimeoutError":
      return door === "bluetooth" ? NOT_READABLE.bluetooth : FALLBACK[door];
    case "InvalidStateError":
      return IN_USE[door] ?? FALLBACK[door];
    case "OverconstrainedError":
      return door === "camera" ? "This camera cannot take pictures the way the page asked. Try the other camera, or choose a photo instead." : FALLBACK[door];
    default:
      return FALLBACK[door];
  }
}
