// The tool list the in-app chat sends the model, built here so the chat and
// the lint that counts what every turn sends read one list (#9933).
import { jsonSchemaOf, type JsonSchema } from "./schema.js";
import { WORKSPACE_TOOLS } from "./tools.js";

export interface ChatToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/** Which tools apply to this turn. */
export interface ChatToolOptions {
  services?: boolean;
  "scan-stations"?: boolean;
  /** The chat's model runs scripts, so it reads the plans they left. */
  scripts?: boolean;
  modules?: ReadonlySet<string> | null;
}

/** Neutral tool defs for the providers, FILTERED by the user's consent. Write
 *  tool descriptions match the mode (propose vs apply-with-undo). Read off +
 *  write off → [] → no tools sent, pure conversation. */
export function chatToolList(prefs: { read_tools: boolean; write_mode: "off" | "ask" | "auto" }, opts: ChatToolOptions = {}, outside: readonly ChatToolSpec[] = []): ChatToolSpec[] {
  const registry = WORKSPACE_TOOLS.filter((t) => !t.sentWhen || !!opts[t.sentWhen])
    // A module's tools only where the module is on. Not knowing which are on
    // (the read failed) sends them all: a tool too many costs characters, a
    // tool hidden costs the person the answer.
    .filter((t) => !t.module || !opts.modules || opts.modules.has(t.module))
    // A part's tools only where the part is on: the module list names it `<module>/<part>`.
    .filter((t) => !t.part || !t.module || !opts.modules || opts.modules.has(`${t.module}/${t.part}`))
    .filter((t) => (t.consentBy === "service-gate" ? true : t.mode === "read" ? prefs.read_tools : prefs.write_mode !== "off"))
    .map((t) => ({
      name: t.name,
      description:
        t.mode === "write" && !t.consentBy
          ? prefs.write_mode === "auto"
            ? t.name === "invoke_action"
              ? `${t.description} (An action whose list_actions entry says undoable: true is applied immediately, tracked and undoable. Any other action PROPOSES the change and the user confirms before it runs.)`
              : `${t.description} (Applied immediately. Every change is tracked and undoable.)`
            : `${t.description} (This PROPOSES the change. The user confirms before anything runs.)`
          : t.description,
      parameters: jsonSchemaOf(t.params),
    }));
  return [...registry, ...(prefs.read_tools ? outside : [])];
}
