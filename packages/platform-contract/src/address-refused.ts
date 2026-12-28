// This server's own refusal to call an address, made before anything is sent.
//
// Its sentence is ours: it names the address the person typed and why, and
// holds nothing a service answered. connectedServiceFetch hides what a failed
// call says, because that can carry a key; it lets this through, since hiding
// it left "could not be reached" where the person needed "a hosted server
// cannot reach your own network".

const NAME = "AddressRefusedError";

export class AddressRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = NAME;
  }
}

/** By name: the api and a module may each hold their own copy of this file. */
export function isAddressRefused(error: unknown): error is AddressRefusedError {
  return error instanceof Error && error.name === NAME;
}
