// Product choices belong to the definition; module manifests still own capabilities.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { validateProductDefinition, type ProductDefinition } from "../packages/platform-contract/src/product-definition.ts";
import { screenDifferences, workspaceScreens } from "./lib/product-screens.ts";

/** The one file in the browser that may open the definition. */
const WEB_DOOR = "web/src/lib/product.ts";
const MENUS = /(?:SidebarNav|ModuleNav|MobileNav|NavSplitRow|phone-menu|sidebarGroups)\.tsx?$/;

const withoutComments = (source: string) => source.split("\n").filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line)).join("\n");

export function repeatedProductLists(source: string): string[] {
  const failures: string[] = [];
  if (/(?:FOUNDATIONAL_ALLOWLIST|(?:DEFAULT|REQUIRED|OPTIONAL|INITIAL)_MODULES)\s*=\s*(?:new Set\s*\()?\s*\[/.test(source)) failures.push("module choices must come from the product definition");
  if (/row\(\s*["']home["']\s*,\s*["']\/["']\s*,\s*["']Home["']\s*\)|>\s*Home\s*<\//.test(source)) failures.push("home navigation must come from the product definition");
  if (/(?:productName|product_name)\s*[:=]\s*["']Cobblr["']/.test(source)) failures.push("product identity must come from the product definition");
  if (/NAV_(?:ORDER|HIDDEN|OVERFLOW|FOLDED)\w*\s*=\s*\[\s*["']|NAV_GROUP_THRESHOLD\s*=\s*\d/.test(source)) failures.push("the menu's order, folds and hidden rows must come from the product definition");
  if (/\}'s workspace`/.test(source)) failures.push("a new workspace's name must come from the product definition");
  return failures;
}

/** What only a menu can get wrong: "Tools" is an ordinary word anywhere else. */
export function repeatedMenuGroups(source: string): string[] {
  return /(["'`])(?:Collections|Tools)\1|>\s*(?:Collections|Tools)\s*<|^\s*(?:Collections|Tools)\s*$/m.test(withoutComments(source)) ? ["the menu's groups must be named by the product definition"] : [];
}

/** Shared web code opens the definition through one file, so none of it can
 *  settle on one product. */
export function secondDoor(file: string, source: string): string[] {
  return file !== WEB_DOOR && /platform-contract\/home-product/.test(source) ? [`the product definition is read through ${WEB_DOOR}`] : [];
}

/** A module's name and whether its manifest turns it on for a new workspace. */
export interface ModuleFact { name: string; on: boolean; retired: boolean }

export function moduleFacts(root = "."): ModuleFact[] {
  return readdirSync(join(root, "modules")).flatMap((dir) => {
    const file = join(root, "modules", dir, "src/module.ts");
    if (!existsSync(file)) return [];
    const source = readFileSync(file, "utf8");
    return [{ name: /^ {2}name:\s*"([^"]+)"/m.exec(source)?.[1] ?? dir, on: /^ {2}autoEnable:\s*true/m.test(source), retired: /^ {2}retirement:/m.test(source) }];
  });
}

/** Every module the definition forgets, or starts differently than the module's own manifest says. */
export function moduleDifferences(facts: readonly ModuleFact[], modules: ProductDefinition["modules"]): string[] {
  return facts.filter((m) => !m.retired).flatMap((m) => {
    if (modules.required.includes(m.name)) return [];
    const starts = modules.initiallyOn.includes(m.name);
    if (!starts && !modules.optional.includes(m.name)) return [`module ${m.name} is not in the definition: add it to modules.${m.on ? "initiallyOn" : "optional"}`];
    if (starts !== m.on) return [`module ${m.name} is in modules.${starts ? "initiallyOn" : "optional"}, but its manifest ${m.on ? "turns it on" : "leaves it off"} for a new workspace`];
    return [];
  });
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name);
    return e.isDirectory() ? files(path) : /\.[cm]?[jt]sx?$/.test(path) && !/\.test\./.test(path) ? [path] : [];
  });
}

export function checkProductDefinition(): string[] {
  const definition = JSON.parse(readFileSync("packages/platform-contract/src/home-product.json", "utf8"));
  const version = JSON.parse(readFileSync("packages/platform-contract/package.json", "utf8")).version;
  const product = validateProductDefinition(definition, version, "home-product.json");
  const inCode = [...files("api/src"), ...files("web/src"), "scripts/install-registry-modules.mjs"].flatMap((file) => {
    const source = readFileSync(file, "utf8");
    const menu = MENUS.test(file);
    return [
      ...repeatedProductLists(source).filter((message) => menu || !message.startsWith("home navigation")),
      ...(menu ? repeatedMenuGroups(source) : []),
      ...(file.startsWith("web/src/") ? secondDoor(file, source) : []),
    ].map((message) => `${file}: ${message}.`);
  });
  return [
    ...inCode,
    ...moduleDifferences(moduleFacts(), product.modules).map((m) => `home-product.json: ${m}.`),
    ...screenDifferences(workspaceScreens(readFileSync("web/src/App.tsx", "utf8")), product.screens).map((m) => `home-product.json: ${m}.`),
  ];
}

if (process.argv[1]?.endsWith("lint-product-definition.ts")) {
  const failures = checkProductDefinition();
  if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; }
}
