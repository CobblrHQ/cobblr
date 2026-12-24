// Run inside a built api image by claude-helper-boot-test.sh, from
// /app/modules/core-ai: the shipped adapter, as Test presses it, against the
// helper container beside it. Its CLI is the stand-in, so no model is called.
import { setPlatform } from "@cobblr/platform-contract";

let def;
setPlatform({ ai: { registerProvider: (d) => (def = d) } });
const { register } = await import("./dist/providers/claude-helper.js");
register();

// The helper may still be starting, or installing its CLI.
let result;
for (let i = 0; i < 90; i++) {
  result = await def.testConnection({});
  if (result.ok || !["unreachable", "busy"].includes(result.reason)) break;
  await new Promise((r) => setTimeout(r, 1000));
}
console.log(JSON.stringify(result));
process.exit(result.ok && result.photos?.read ? 0 : 1);
