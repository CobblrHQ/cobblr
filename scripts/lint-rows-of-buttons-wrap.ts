#!/usr/bin/env tsx
// A flex row that holds three or more buttons or links with words lets them wrap (flex-wrap, or SectionHead), so at 200% text they never run past a phone.
//
// THE BUG THIS PREVENTS. Print updates' Discord line grew from one button to three in a row that could not wrap, and Machine managers was 455 px wide in a 393 px phone at 200% text (#9869, 2026-12-17)
//
// THE RULE. An element whose class list is a flex row (`flex` or
// `inline-flex`) and that draws three or more worded controls (`button`, `a`,
// `Link`, `NavLink`) as its own children also says `flex-wrap`. A plain flex
// row is no-wrap by default, and each word doubles at 200% text. A column
// (`flex-col`) and a row asked to scroll sideways (`overflow-x-auto`) pass.
// A section's words with its controls opposite is SectionHead, which wraps.
// A row that cannot reach a phone says why on the line above it or its own,
// `ROW-OF-BUTTONS: <reason>` in a comment.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. Two controls are not judged:
// every dialog's Cancel and Save is that row, and two short words fit a phone
// at 200%. An icon button is 44 px at any text size, so it is not counted; nor
// is a control that may shrink to nothing (`min-w-0`, a queue row's own body).
// The two sides of a condition count once, the larger. Controls drawn by a
// `.map` or by another component are not counted: their number is not in the
// source. Only the fabrication screens and the shared package are read, where
// every row was looked at when the rule was written; the rest of web/src has
// not been.
//
//   npx tsx scripts/lint-rows-of-buttons-wrap.ts   (pnpm lint rows-of-buttons-wrap)
import ts from "typescript";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { onlyChanged } from "./lib/lint-only-files.ts";

/** Where the rule bites: directories, and the pages that are fabrication's. */
const ROOTS = [
  "packages/platform-web/src",
  "web/src/features/digifab",
  "web/src/pages/DigifabPage.tsx",
  "web/src/pages/PrintUpdatesPanel.tsx",
  "web/src/pages/DevicesPage.tsx",
  "web/src/pages/EdgeBridgesPage.tsx",
  "web/src/pages/MachineStationPage.tsx",
];

/** This many worded controls side by side are wider than a phone at 200% text. */
const TOO_MANY = 3;
const CONTROLS = new Set(["button", "a", "Link", "NavLink"]);

/** One offending place. `line` is 1-based for a clickable path:line. */
interface Violation {
  file: string;
  line: number;
  what: string;
}

function* walk(path: string): Generator<string> {
  let isDir: boolean;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    return;
  }
  if (!isDir) {
    if (path.endsWith(".tsx") && !path.endsWith(".test.tsx")) yield path;
    return;
  }
  for (const name of readdirSync(path)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    yield* walk(join(path, name));
  }
}

/** Every class an element's className spells out, whichever way it is built. */
function classesOf(open: ts.JsxOpeningElement): Set<string> {
  const out = new Set<string>();
  const read = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || n.kind === ts.SyntaxKind.TemplateHead || n.kind === ts.SyntaxKind.TemplateMiddle || n.kind === ts.SyntaxKind.TemplateTail)
      for (const c of (n as ts.LiteralLikeNode).text.split(/\s+/)) if (c) out.add(c);
    ts.forEachChild(n, read);
  };
  for (const a of open.attributes.properties)
    if (ts.isJsxAttribute(a) && a.name.getText() === "className" && a.initializer) read(a.initializer);
  return out;
}

const hasLetters = (s: string) => /\p{L}{2}/u.test(s);

/** Does this draw words, rather than an icon alone? A value read from the code counts as words. */
function drawsWords(n: ts.Node): boolean {
  if (ts.isJsxText(n)) return hasLetters(n.text);
  if (ts.isStringLiteralLike(n)) return hasLetters(n.text);
  if (ts.isTemplateExpression(n) || ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isCallExpression(n)) return n.getText() !== "undefined";
  if (ts.isJsxElement(n) || ts.isJsxFragment(n)) return n.children.some(drawsWords);
  if (ts.isJsxExpression(n)) return !!n.expression && drawsWords(n.expression);
  if (ts.isParenthesizedExpression(n)) return drawsWords(n.expression);
  if (ts.isConditionalExpression(n)) return drawsWords(n.whenTrue) || drawsWords(n.whenFalse);
  if (ts.isBinaryExpression(n)) return drawsWords(n.right);
  return false;
}

/** How many worded controls this child puts in the row it sits in. */
function controlsIn(n: ts.Node): number {
  if (ts.isJsxElement(n)) return CONTROLS.has(n.openingElement.tagName.getText()) && !classesOf(n.openingElement).has("min-w-0") && n.children.some(drawsWords) ? 1 : 0;
  if (ts.isJsxFragment(n)) return n.children.reduce((sum, c) => sum + controlsIn(c), 0);
  if (ts.isJsxExpression(n)) return n.expression ? controlsIn(n.expression) : 0;
  if (ts.isParenthesizedExpression(n)) return controlsIn(n.expression);
  if (ts.isConditionalExpression(n)) return Math.max(controlsIn(n.whenTrue), controlsIn(n.whenFalse));
  if (ts.isBinaryExpression(n)) return Math.max(controlsIn(n.left), controlsIn(n.right));
  return 0;
}

const isRow = (c: Set<string>) => c.has("flex") || c.has("inline-flex");
const givesRoom = (c: Set<string>) => ["flex-wrap", "flex-wrap-reverse", "flex-col", "flex-col-reverse", "overflow-x-auto", "overflow-x-scroll"].some((x) => c.has(x));

/** The check. Return every violation in one file; an empty array is a pass. */
export function check(file: string, src: string): Violation[] {
  const out: Violation[] = [];
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const lines = src.split("\n");
  const visit = (n: ts.Node): void => {
    if (ts.isJsxElement(n)) {
      const classes = classesOf(n.openingElement);
      if (isRow(classes) && !givesRoom(classes)) {
        const count = n.children.reduce((sum, c) => sum + controlsIn(c), 0);
        const at = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const said = [lines[at - 1] ?? "", lines[at] ?? ""].some((l) => /(\/\/|\/\*) ROW-OF-BUTTONS: (?!\*\/)\S/.test(l));
        if (count >= TOO_MANY && !said) out.push({ file, line: at + 1, what: `${count} worded controls in a flex row that cannot wrap: at 200% text it runs past a phone's edge` });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

if (process.argv[1] && /lint-rows-of-buttons-wrap\.ts$/.test(process.argv[1])) {
  const violations: Violation[] = [];
  // The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
  for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));
  if (violations.length) {
    console.error(`lint:rows-of-buttons-wrap - ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
    console.error("Add flex-wrap to the row, or draw a section's words and controls with SectionHead from @cobblr/platform-web");
    process.exit(1);
  }
  console.log(`lint:rows-of-buttons-wrap OK`);
}
