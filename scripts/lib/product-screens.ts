// What web/src/App.tsx answers each workspace address with, read from its own
// route table, so the product definition's list can be held to it.
//
// A redirect is not a screen and is left out. So is a route whose address is
// worked out as it runs: a named collection's own short address, which is the
// same screen as /instances/:name.
import ts from "typescript";
import { OPEN_RECORD_ROUTE } from "../../packages/platform-contract/src/instance-detail.ts";

export type ScreenRow =
  | { path: string; screen: "page"; page: string }
  | { path: string; screen: "module"; module: string }
  | { path: string; screen: "collection" | "record" | "view" | "app" };

/** Components that stand around a screen rather than being one. */
const AROUND = new Set(["InstanceHubGate", "WorksWith", "ModuleOffGate", "Suspense"]);
/** The components that are this shell's copy of an engine screen. */
const ENGINE: Record<string, "collection" | "record" | "view" | "app"> = {
  InstancePage: "collection",
  OpenRecordPage: "record",
  SavedViewPage: "view",
  PortalViewPage: "view",
  AppPlayerPage: "app",
};

const opening = (n: ts.Node): ts.JsxOpeningLikeElement | null => (ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null);

function attribute(el: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return el.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);
}

/** The component a route draws: the first in its element that is not only around it. */
function componentOf(node: ts.Node | undefined): string | null {
  if (!node) return null;
  const name = opening(node)?.tagName.getText();
  if (name && /^[A-Z]/.test(name) && !AROUND.has(name)) return name;
  let found: string | null = null;
  ts.forEachChild(node, (child) => { found ??= componentOf(child); });
  return found;
}

export function workspaceScreens(app: string): ScreenRow[] {
  const file = ts.createSourceFile("App.tsx", app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const moduleUi = new Map([...app.matchAll(/const (\w+) = lazy\(\(\) => import\("@cobblr\/([a-z0-9-]+)\/ui"\)/g)].map((m) => [m[1]!, m[2]!] as const));
  const out: ScreenRow[] = [];

  const add = (path: string, component: string | null) => {
    if (!component || component === "Navigate" || /(?:Redirect|Escape)$/.test(component)) return;
    const module = moduleUi.get(component);
    if (module) out.push({ path, screen: "module", module });
    else if (ENGINE[component]) out.push({ path, screen: ENGINE[component]! });
    else out.push({ path, screen: "page", page: component });
  };

  const visit = (node: ts.Node, under: string): void => {
    const el = opening(node);
    if (el?.tagName.getText() !== "Route") {
      ts.forEachChild(node, (child) => visit(child, under));
      return;
    }
    const given = attribute(el, "path")?.initializer;
    const expression = given && ts.isJsxExpression(given) ? given.expression : undefined;
    const own = given && ts.isStringLiteral(given) ? given.text : expression?.getText() === "OPEN_RECORD_ROUTE" ? OPEN_RECORD_ROUTE : null;
    const path = own === null ? under : own.startsWith("/") ? own : `${under}/${own}`;
    if (ts.isJsxElement(node)) {
      for (const child of node.children) visit(child, path);
      return;
    }
    if (own === "*" || (own === null && !attribute(el, "index"))) return;
    add(path, componentOf(attribute(el, "element")?.initializer));
  };

  const roots = ["ACCOUNT_ROUTES", "MemberOrgScopedRoutes"];
  const found = new Set<string>();
  ts.forEachChild(file, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && roots.includes(node.name.text)) { found.add(node.name.text); visit(node, ""); }
    if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) if (roots.includes(d.name.getText())) { found.add(d.name.getText()); visit(d, ""); }
  });
  for (const root of roots) if (!found.has(root)) throw new Error(`web/src/App.tsx has no ${root}: the route table moved, so update scripts/lib/product-screens.ts`);
  return out;
}

const said = (s: ScreenRow): string => (s.screen === "page" ? s.page : s.screen === "module" ? `the ${s.module} module's screens` : `the engine's ${s.screen} screen`);

/** Every address the shell and the definition disagree about, in words. */
export function screenDifferences(shell: readonly ScreenRow[], product: readonly ScreenRow[]): string[] {
  const out: string[] = [];
  const listed = new Map(product.map((s) => [s.path, s] as const));
  for (const s of shell) {
    const theirs = listed.get(s.path);
    if (!theirs) out.push(`web/src/App.tsx answers ${s.path} with ${said(s)}, and the definition's screens do not list it`);
    else if (said(theirs) !== said(s)) out.push(`web/src/App.tsx answers ${s.path} with ${said(s)}, and the definition says ${said(theirs)}`);
    listed.delete(s.path);
  }
  for (const s of listed.values()) out.push(`the definition answers ${s.path} with ${said(s)}, and web/src/App.tsx has no such address`);
  return out;
}
