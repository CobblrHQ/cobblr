// How long a driver waits on a manager before giving up. A request with no
// timeout waits forever on a manager that has stopped answering, and the poll
// worker waits with it (#4031: FDM Monster). Every driver fetch carries one
// of these; lint:driver-fetch-has-timeout holds it.

/** A status read, a command, a login. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Sending a file, which can be tens of megabytes over a slow LAN. */
export const UPLOAD_TIMEOUT_MS = 120_000;

export const requestSignal = (): AbortSignal => AbortSignal.timeout(REQUEST_TIMEOUT_MS);
export const uploadSignal = (): AbortSignal => AbortSignal.timeout(UPLOAD_TIMEOUT_MS);

/** The slowest link an upload is still allowed to be sent over, in bytes a second. A bigger file gets longer than the floor. */
const SLOWEST_UPLOAD_BYTES_PER_SEC = 256 * 1024;
const MOST_UPLOAD_MS = 30 * 60_000;
/** How long sending `bytes` may take: the 120 s the design promises, more for a file too big to cross a slow link in that. */
export const uploadTimeoutMs = (bytes: number): number => Math.min(MOST_UPLOAD_MS, Math.max(UPLOAD_TIMEOUT_MS, Math.ceil(bytes / SLOWEST_UPLOAD_BYTES_PER_SEC) * 1000));
