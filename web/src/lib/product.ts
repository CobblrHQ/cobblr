// The one door in the browser to what this product is: its menu, its words,
// who lands where and how a new account starts. Shared code asks here and never
// names a product (lint:product-definition).
//
// Only the parts a browser reads are imported, so the address list and the
// install pins stay out of the first load. The file is checked when the server
// starts and by the lint, which is why no validator is carried here.
import { firstRun, navigation, words, workAreas } from "@cobblr/platform-contract/home-product.json";
import type { ProductDefinition } from "@cobblr/platform-contract/product-definition";

export const productNavigation = navigation as ProductDefinition["navigation"];
export const productWords = words as ProductDefinition["words"];
export const productWorkAreas = workAreas as ProductDefinition["workAreas"];
export const productFirstRun: ProductDefinition["firstRun"] = firstRun;
