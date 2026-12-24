#!/usr/bin/env tsx
// A box hung from a control (absolute, from one side or below it) that is wide, or as wide as its words, opens in AnchoredPopover or PopoverLayer, or carries a viewport clamp (max-w-[calc(100vw-2rem)]), so at 200% text it never runs off a phone.
//
// THE BUG THIS PREVENTS. the notifications and search panels, w-80, are 640 px at 200% text on a 393 px phone (#9080, #9081, 2026-11-01).
// And the Machines list's States menu, min-w-44, grew with its words and made
// the page 475 px wide on the same phone: a minimum is not a width, and this
// lint judged only widths (2026-12).
//
// THE RULE. A class list is a hung box when it holds `absolute` and either one
// of an unprefixed `left-0` and `right-0`, or a place below or above its
// trigger (`mt-1`, `mb-2`, `top-full`, `bottom-full`). It is refused when it
// can outgrow a phone, and holds no viewport clamp (a `max-w-[...]` whose
// value names `vw`):
//   - a fixed width of 12rem or more (`w-48` and up, `w-[13rem]`, or
//     `w-[Npx]` over 361 px);
//   - a minimum width (`min-w-44`), or `w-max`, `w-fit`, `w-auto`;
//   - no width at all: it is as wide as its words.
// Widths are rem, so 200% text doubles
// them: `w-80` is 320 px at 100% and 640 px at 200%, and hung from a button
// near a phone's edge it runs off the other one. 12rem is where that starts
// (384 px at 200%, past the 361 px a 393 px phone leaves inside its gutter).
// A clamp holds a box's width, not its place, so a menu is better opened in
// AnchoredPopover (@cobblr/platform-web), whose PopoverLayer keeps itself on
// the screen. A box that cannot reach a phone says why on the
// same line, `PHONE-MENU: <reason>` in a comment.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. One class list on one line.
// A box as wide as what it hangs from is not judged: `w-full`, `left-0` with
// `right-0`, `inset-x-*` (every search box's list of matches). Nor is a strip
// as tall as its holder, `inset-y-*` or `top-0` with `bottom-0` (a progress
// bar's fill, a row's hover actions): it is part of its row, not hung from it.
// A width set only at a breakpoint (`sm:w-80`) is a desk's, not a phone's,
// and is not judged; nor is a width from a style attribute or a class list
// built across lines. Nothing has tested the boundary past those yet.
//
// PROVE IT RED: scripts/lint-menus-fit-the-phone.test.ts holds each shape that
// ran off, as it was written.
//
//   npx tsx scripts/lint-menus-fit-the-phone.ts   (pnpm lint menus-fit-the-phone)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

/** Where the rule bites. Keep it narrow: a lint over the whole repo judges
 *  files whose authors never heard of it. */
const ROOTS = ["web/src", "modules", "packages"];

/** One offending place. `line` is 1-based for a clickable path:line. */
interface Violation {
  file: string;
  line: number;
  what: string;
}

function* walk(dir: string): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    // An embedded payload (a base64 build) holds no code to judge and is megabytes.
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !isEmbeddedPayload(p)) yield p;
  }
}

/** An unprefixed fixed width that, doubled by 200% text, is wider than a phone leaves (361 px). */
function tooWideForAPhone(t: string): boolean {
  const scale = /^w-(\d+(?:\.\d+)?)$/.exec(t);
  if (scale) return Number(scale[1]) * 0.25 * 32 > 361;
  const rem = /^w-\[(\d+(?:\.\d+)?)rem\]$/.exec(t);
  if (rem) return Number(rem[1]) * 32 > 361;
  const px = /^w-\[(\d+)px\]$/.exec(t);
  return !!px && Number(px[1]) > 361;
}

/** Hung from a control: from one side of its holder, or below or above it. */
function isHung(tokens: string[]): boolean {
  const has = (t: string) => tokens.includes(t);
  if (!has("absolute")) return false;
  if (has("w-full") || (has("left-0") && has("right-0")) || tokens.some((t) => /^inset-x-/.test(t))) return false;
  if (tokens.some((t) => /^inset-y-/.test(t)) || (has("top-0") && has("bottom-0"))) return false;
  return has("left-0") || has("right-0") || has("top-full") || has("bottom-full") || tokens.some((t) => /^m[tb]-/.test(t));
}

/** Why this box can be wider than a phone leaves at 200% text, or null. */
function outgrowsAPhone(tokens: string[]): string | null {
  const wide = tokens.find((t) => tooWideForAPhone(t));
  if (wide) return `at ${wide}`;
  const least = tokens.find((t) => /^min-w-/.test(t) && t !== "min-w-0");
  if (least) return `at ${least}, a least width and no most,`;
  const words = tokens.find((t) => /^w-(max|fit|auto)$/.test(t));
  if (words) return `at ${words}, as wide as its words,`;
  return tokens.some((t) => /^(w|size)-/.test(t)) ? null : "with no width, so as wide as its words,";
}

/** The check. Return every violation in one file; an empty array is a pass. */
export function check(file: string, src: string): Violation[] {
  const out: Violation[] = [];
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/(\/\/|\/\*) PHONE-MENU: \S/.test(line)) continue;
    for (const list of line.match(/["'`][^"'`]*["'`]/g) ?? []) {
      const tokens = list.slice(1, -1).split(/\s+/);
      if (!isHung(tokens) || tokens.some((t) => /^max-w-\[[^\]]*vw/.test(t))) continue;
      const why = outgrowsAPhone(tokens);
      if (!why) continue;
      out.push({ file, line: i + 1, what: `a box hung from its control ${why} with no viewport clamp: at 200% text it runs off a phone` });
      break;
    }
  }
  return out;
}

if (process.argv[1] && /lint-menus-fit-the-phone\.ts$/.test(process.argv[1])) {
  const violations: Violation[] = [];
  // The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
  for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));

  if (violations.length) {
    console.error(`lint:menus-fit-the-phone - ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
    console.error("open it in <AnchoredPopover> (@cobblr/platform-web), which keeps itself on the screen; a panel that is always at the edge may add max-w-[calc(100vw-2rem)] instead");
    process.exit(1);
  }
  console.log(`lint:menus-fit-the-phone OK`);
}
