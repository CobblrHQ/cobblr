import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";
import type { CustomerChoice } from "@cobblr/platform-contract/customer-choice";

/** A change the counts or the record do not allow, said in words, with the
 *  status a route answers it with. An action answers the same sentence. */
export class Refused extends ActionRefusal {
  readonly code: string;
  readonly status: number;
  /** The customers on file it could be, when that is the question. */
  readonly choices: CustomerChoice[] | undefined;
  constructor(code: string, message: string, status = 409, choices?: CustomerChoice[]) {
    super(message);
    this.code = code;
    this.status = status;
    this.choices = choices;
  }
}
