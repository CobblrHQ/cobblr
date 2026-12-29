// What the assignment worker does with a send that did not go ahead. Every code a send can answer is named here, so a code added
// to sendJob fails the typecheck until someone says what a pool job does with it; an answer nobody named used to fail the job for
// good (a printer a robot cell held took the job down with it, and its untouched bed was marked Needs clearing).
import type { SendJobResult } from "./jobs-core.js";

type Refusal = Extract<SendJobResult, { ok: false }>["code"];

/** "try_next": nothing reached the printer and the job is still good, so it goes back to the pool for another printer or a later
 *  pass. "fail": the job itself cannot be sent. "waits_for_a_person": the printer may have it; the job stays where it is. */
export type PoolRefusalPlan = "try_next" | "fail" | "waits_for_a_person";

export function planForRefusal(code: Refusal): PoolRefusalPlan {
  switch (code) {
    case "machine_held":
    case "printer_lent":
    case "machine_problem":
    case "already_sending":
    case "bed_not_clear":
    case "material_not_ready":
    case "batch_approval_required":
    case "review_required":
      return "try_next";
    case "start_unknown":
      return "waits_for_a_person";
    case "not_found":
    case "already_sent":
    case "already_terminal":
    case "no_connection":
    case "unknown_device":
    case "file_missing":
    case "send_failed":
      return "fail";
    default: {
      const unnamed: never = code;
      return unnamed;
    }
  }
}
