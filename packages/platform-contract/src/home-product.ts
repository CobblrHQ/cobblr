import { readFileSync } from "node:fs";
import { validateProductDefinition } from "@cobblr/platform-contract/product-definition";

// The server's door to the home product, checked as it starts. The browser reads
// the same file through web/src/lib/product.ts, without the validator.
const read = (file: string): unknown => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const platform = read("../package.json") as { version: string };

export const homeProduct = validateProductDefinition(read("./home-product.json"), platform.version, "home-product.json");
