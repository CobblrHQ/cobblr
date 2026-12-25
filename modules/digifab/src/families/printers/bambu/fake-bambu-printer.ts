// A stand-in Bambu printer behind the cloud transport, behaving as machines are
// recorded to: it answers each command by its sequence_id, drops a start
// without `md5` and `ams_mapping2` in silence, and under the lock answers only
// by showing HMS 0500_0500_0001_0007. Nothing touches a broker.
import type { BambuAnswer, BambuLiveFacts, BambuTransport } from "./bambu-start-from-card.js";

type Body = Record<string, unknown> & { command: string; sequence_id: string };

export interface FakeBambuOptions {
  locked?: boolean;
  /** Takes the message and never answers. */
  deaf?: boolean;
  /** Answers every command with this failure. */
  refuses?: string;
  /** Answers success and never starts anything. */
  nothingStarts?: boolean;
}

export function fakeBambu(gcodeState: string | null = "IDLE", firmware: string | null = "01.07.00.00", opts: FakeBambuOptions = {}) {
  const facts: BambuLiveFacts = { firmware, gcodeState, subtask: null, locked: false, cancelled: false, reports: 0 };
  let live = true;
  const sent: Array<Record<string, unknown>> = [];
  const published: Array<{ serial: string; payload: Record<string, unknown> }> = [];
  const waiting = new Map<string, BambuAnswer | null>();
  const receive = (section: string, body: Body) => {
    if (body.command === "pushall") {
      if (!opts.deaf) facts.reports = (facts.reports ?? 0) + 1;
      return;
    }
    if (body.command === "project_file" && (!("md5" in body) || !("ams_mapping2" in body))) return;
    if (opts.locked && body.command !== "ledctrl") { facts.locked = true; return; }
    if (opts.deaf) return;
    const key = `${body.command}:${body.sequence_id}`;
    if (waiting.has(key)) waiting.set(key, opts.refuses ? { result: "failed", reason: opts.refuses } : { result: "success", reason: "" });
    if (section === "print" && body.command === "project_file" && !opts.refuses && !opts.nothingStarts) {
      Object.assign(facts, { gcodeState: "PREPARE", subtask: body.subtask_name, reports: (facts.reports ?? 0) + 1 });
    }
  };
  const t: BambuTransport = {
    publish: (_conn, serial, payload) => {
      if (!live) return false;
      const [section, body] = Object.entries(payload as Record<string, Body>)[0]!;
      if (body.command !== "pushall") {
        sent.push(payload);
        published.push({ serial, payload });
      }
      queueMicrotask(() => receive(section, body));
      return true;
    },
    live: () => (live ? facts : null),
    expect: (_conn, _serial, command, sequence) => {
      const key = `${command}:${sequence}`;
      waiting.set(key, null);
      return () => waiting.get(key) ?? null;
    },
    waits: { answer: 120, report: 60, start: 200 },
  };
  return { t, sent, published, facts, goOffline: () => { live = false; } };
}
