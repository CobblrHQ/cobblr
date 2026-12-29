// Imported first by the api's entry point: FIPS mode has to be on before any
// module hashes or derives anything.

import { ed25519Available, enableFipsMode } from "@cobblr/platform-contract/approved-crypto";
import { env } from "./env.js";

if (env.COBBLR_FIPS_MODE) {
  try {
    enableFipsMode();
  } catch (err) {
    console.error(`Refusing to boot: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log("[fips] FIPS mode is on");
  if (!ed25519Available()) console.warn("[fips] this provider has no Ed25519: Discord buttons and module registry signature checks will refuse");
}
