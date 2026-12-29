import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";

/** A change the counts or the record do not allow, said in words, with the
 *  status a route answers it with. An action answers the same sentence. */
export class Refused extends ActionRefusal {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
