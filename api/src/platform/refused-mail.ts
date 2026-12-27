// Mail sent to a forwarding address that is not in use, counted for /healthz.
//
// The sender's mail server is refused during delivery (inbound-address-refusal.ts),
// but nothing told the operator: a signing secret changed by mistake makes every
// address everyone saved stop working at once, and it read as a quiet day (#9207).
//
// One number, with no reason beside it. /healthz is public, and "the signature was
// good but the person left" would tell a stranger which addresses are real. The log
// line carries the reason, for whoever can read the logs, and nothing of the message:
// not the address, the sender, the subject or a word of the body.
//
// Process-local, like guard-refusals.ts: a fresh container starts at zero.

const HOUR_MS = 60 * 60_000;
/** Keep the ring bounded: past this somebody is sending a flood. */
const CAP = 20_000;
const recent: number[] = [];
let total = 0;

/** Count a delivery's answer when it is the refusal of an address. Called where mail
 *  arrives, never on a replay, which is the operator's own doing. */
export function noteIfMailRefused(answer: { body: Record<string, unknown> }, now: number = Date.now()): void {
  const code = (answer.body.error as { code?: unknown } | undefined)?.code;
  if (code !== "address_not_recognised") return;
  recent.push(now);
  if (recent.length > CAP) recent.splice(0, recent.length - CAP);
  total += 1;
  console.warn(`[inbound-mail] refused reason=${answer.body.reason === "not_a_member" ? "not_a_member" : "bad_token"}`);
}

/** Mail refused in the last hour and since this process started. */
export function refusedMail(now: number = Date.now()): { last_hour: number; since_start: number } {
  const cut = now - HOUR_MS;
  while (recent.length > 0 && recent[0]! < cut) recent.shift();
  return { last_hour: recent.length, since_start: total };
}

/** Tests only. */
export function resetRefusedMail(): void {
  recent.length = 0;
  total = 0;
}
