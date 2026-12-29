import { AddressRefusedError } from "@cobblr/platform-contract/address-refused";

/** A sentence a driver wrote itself, with at most a status number in it: safe to save and to send. */
export class BackupAnswer extends Error {}

/** An external destination may echo its credentials in an error. Only a driver's own
 * sentence, the address guard's, or this fixed one reaches history or notices. */
export async function backupDriverAnswer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BackupAnswer || error instanceof AddressRefusedError) throw error;
    throw new Error("The backup destination refused the request. Check its connection and permissions.");
  }
}
