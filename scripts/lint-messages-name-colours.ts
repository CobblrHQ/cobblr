#!/usr/bin/env tsx
// Messages about filament name colours through nameColour before sending them.
// THE BUG THIS PREVENTS. A slot notification showed a hex instead of white PLA.
// THE RULE. Sentence fields and filament sentence templates cannot embed a hex
// literal or interpolate a raw colour. CSS, storage and tagged SQL are data.
// THE BOUNDARY. Search keys contain raw colours but are not sentences. This
// checks message-producing source, not transport HTML's style declarations.
// PROVE IT RED: a-person-reads-a-colour-name tests both offending forms.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { onlyChanged } from "./lib/lint-only-files.ts";
import { bareColourMessages } from "./lib/bare-colour-messages.ts";

const ROOTS = ["api/src", "modules", "packages/platform-contract/src"];
function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || /^(node_modules|dist|tests)$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) yield path;
  }
}
const errors: string[] = [];
for (const root of ROOTS) for (const file of files(root)) {
  if (!onlyChanged(file)) continue;
  const source = readFileSync(file, "utf8");
  if (!/notifications\.|eventType:|questionWords|manyWords|printerMaterialRefusal|rankPrinters/.test(source)) continue;
  for (const line of bareColourMessages(source)) errors.push(`${file}:${line}: name the colour with nameColour before building a sentence`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else console.log("lint:messages-name-colours OK");
