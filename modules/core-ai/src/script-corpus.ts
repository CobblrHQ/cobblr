// Questions that take several reads, a join or a sum: what cobblr_run is for
// (#10145). Asked of a model twice, with scripts and without, before it goes
// on the list that gives its chat scripts (api/script-models.ts):
//
//   scripts/bench-action-rail.ts … --script-cases             without
//   scripts/bench-action-rail.ts … --script-cases --scripts   with
//
// Beside the whole chat corpus, not instead of it: a model that answers these
// better and "where is my drill" worse is not better off. The answers are what
// the bench's own --seed makes. Kept out of CHAT_CORPUS, whose every case also
// claims what the chat does with no model at all.
import type { CorpusCase } from "./chat-corpus.js";

type ScriptCase = Omit<CorpusCase, "no_ai" | "cat">;

const READS = "read:list_records|count_records|search_records|get_record|list_related";

const cases: ScriptCase[] = [
  { say: "how many of my machines are not RailCores", ai: READS, says: ["6"] },
  { say: "which maker do I have the most machines from, and how many is that", ai: READS, says: ["RailCore", "8"] },
  { say: "add up how many M3 and M5 screws I have together", ai: READS, says: ["250"] },
  { say: "which of my delta printers is an Anycubic", ai: READS, says: ["Kossel"], unsays: ["Rostock"] },
  { say: "of the spices, which do I have more than one of", ai: READS, says: ["paprika"], unsays: ["cumin"] },
  { say: "list every maker that I have exactly one machine from", ai: READS, says: ["Bambu", "SeeMeCNC", "Anycubic"] },
  { say: "do I have more 3D Systems machines or more deltas", ai: READS, says: ["3D Systems"] },
  // A single lookup is cheaper as one plain call: a model that reaches for a
  // script here costs more for the same answer, and the tokens column says so.
  { say: "how many M3 screws do I have", ai: READS, says: ["200"] },
];

export const SCRIPT_CORPUS: CorpusCase[] = cases.map((c) => ({ ...c, cat: "script", no_ai: { kind: "none" } }));
