import type { CustomerChoice } from "@cobblr/platform-contract/customer-choice";

// A request this module turns down, in a sentence a person can act on. The
// routes answer it with its status, the actions with { ok: false, error }.
export class Refusal extends Error {
  readonly code: string;
  readonly status: number;
  /** The app that has to be turned on first, when that is the reason. */
  readonly module: string | undefined;
  /** The customers on file it could be, when that is the question. */
  readonly choices: CustomerChoice[] | undefined;
  constructor(code: string, message: string, status = 409, module?: string, choices?: CustomerChoice[]) {
    super(message);
    this.code = code;
    this.status = status;
    this.module = module;
    this.choices = choices;
  }
}
export const gone = (what: string) => new Refusal("not_found", `That ${what} is not here any more.`, 404);
