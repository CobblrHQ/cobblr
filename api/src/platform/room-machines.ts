// The machines on the wall (#10292): each one's name, picture, what it prints,
// how long is left, the colours on it and the one thing it needs. Read from
// whichever module declares a "farm" source (app-sources.ts), as the viewer
// and through that module's own route, so no name of a module is here and a
// role or a feature that is off answers as it would anywhere else.
import { platform } from "@cobblr/platform-contract";
import type { RoomMachine } from "@cobblr/platform-contract/room-question-rules";
import { signSession } from "../auth/jwt.js";
import { ttlCache } from "../lib/ttl-cache.js";
import { selfFetch } from "./self-fetch.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** "plates/Bracket v3.gcode.3mf" reads as "Bracket v3" from across a room. */
export function jobName(file: string | null): string | null {
  if (!file) return null;
  return (file.split(/[\\/]/).pop() ?? file).replace(/(\.(gcode|bgcode|3mf|gco|g|stl))+$/i, "").replace(/_+/g, " ").trim() || file;
}

function stateOf(d: Obj): RoomMachine["state"] {
  if (d.out_of_contact) return "unreachable";
  const klass = str(d.klass);
  if (klass === "printing" || klass === "paused") return klass;
  if (klass === "error") return "trouble";
  if (klass === "offline" || klass === "unknown") return "unreachable";
  return "idle";
}

/** The one thing a person should do, the most pressing first. */
function needOf(d: Obj, state: RoomMachine["state"]): string | null {
  if (d.lent) return null;
  if (state === "trouble") return "Needs a look: it reports a problem";
  if (state === "paused") return "Paused: needs a look";
  if (state === "unreachable") return null;
  if (d.needs_attention || (str(obj(d.bed).state) === "needs_clearing" && state !== "printing")) return "Clear the bed";
  if (state === "idle" && str(d.klass) === "complete") return "Take the print off";
  return null;
}

/** The farm source's answer as rows for the wall. Pure. */
export function shapeRoomMachines(body: unknown): RoomMachine[] {
  const out: RoomMachine[] = [];
  for (const c of arr(obj(body).connections)) {
    for (const d of arr(c.devices)) {
      const machine = obj(d.linked_machine);
      const live = obj(d.live);
      const job = obj(d.active_job);
      const outside = obj(d.outside_print);
      const state = stateOf(d);
      const running = state === "printing" || state === "paused";
      const percent = num(live.progress) ?? num(outside.progress);
      const fraction = percent !== null ? percent / 100 : num(job.progress);
      const eta = num(job.eta_sec);
      out.push({
        id: str(machine.id) ?? `${str(c.connection_id) ?? ""}:${str(d.id) ?? ""}`,
        name: str(machine.name) ?? str(d.name) ?? "A machine",
        imagePath: str(machine.image_path),
        state,
        job: running ? jobName(str(job.file_ref) ?? str(outside.file) ?? str(outside.file_ref)) : null,
        progress: running && fraction !== null ? Math.min(1, Math.max(0, fraction)) : null,
        minutesLeft: running ? num(live.remaining_min) ?? num(outside.remaining_min) ?? (eta === null ? null : Math.ceil(eta / 60)) : null,
        colours: arr(d.loaded).slice(0, 4).map((l) => ({ hex: str(l.color), label: str(l.label) ?? "" })),
        needs: needOf(d, state) ?? (c.sign_in_expired === true ? "Sign in to its account again" : null),
        lastContact: str(obj(d.out_of_contact).last_contact),
      });
    }
  }
  // What needs somebody first, then what is running, then by name.
  const rank = (m: RoomMachine) => (m.needs ? 0 : m.state === "printing" ? 1 : m.state === "unreachable" ? 3 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Several screens in one room ask together; they share one read. */
const reads = ttlCache<{ machines: RoomMachine[]; source: boolean }>(4_000);

export class RoomMachinesUnread extends Error {}

export async function roomMachines(p: { orgId: string; slug: string; userId: string }): Promise<{ machines: RoomMachine[]; source: boolean }> {
  return reads.get(`${p.orgId}:${p.userId}`, async () => {
    const source = (await platform().appSources.list(p.orgId)).find((s) => s.enabled && s.block?.renderer === "farm");
    if (!source) return { machines: [], source: false };
    const query = source.query.some((q) => q.name === "loaded") ? "?loaded=1" : "";
    const res = await selfFetch(`/api/v1/orgs/${encodeURIComponent(p.slug)}${source.path}${query}`, {
      headers: { authorization: `Bearer ${await signSession(p.userId)}` },
    });
    if (res.status === 403 || res.status === 404) return { machines: [], source: false };
    // Not an empty wall: the screen must say it could not read, never that there is nothing.
    if (!res.ok) throw new RoomMachinesUnread(`the machines answered ${res.status}`);
    return { machines: shapeRoomMachines(await res.json()), source: true };
  });
}
