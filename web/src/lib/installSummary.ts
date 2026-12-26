// Turning what an install did into what a person reads.
//
// The fact that matters most is the one nothing on screen can show: a bundle
// that skins a module's default table creates no table and no nav entry, so a
// complete install of it changes nothing visible. Saying so, and naming where
// the parts DID land, is the whole job here.

import type { BundleInstallSummary } from "./api";
import { withArticle } from "@cobblr/platform-contract/plural";

/** One thing the install changed, and where to go and look at it. */
export interface InstallChange {
  /** What changed, in a person's words. */
  text: string;
  /** Where it lives, when there is somewhere to go. */
  href?: string;
  /** The label for that link. */
  linkLabel?: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A module or instance name as a person sees it in the nav. */
export function prettyModule(name: string): string {
  return name
    .replace(/^core-/, "")
    .split(/[-_]/)
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/** The names the menu shows for modules, by module name (`digifab` ->
 *  "Digital Fabrication"). Absent, a module reads as its prettified id. */
export type ModuleNames = Readonly<Record<string, string>>;

const moduleName = (name: string, names?: ModuleNames) => names?.[name] ?? prettyModule(name);

function listed(items: string[]): string {
  const rest = [...items];
  const last = rest.pop()!;
  return rest.length ? `${rest.join(", ")} and ${last}` : last;
}

/**
 * The headline: what this install means in one sentence. The sheet already
 * says "<bundle> is set up." above it, so this says what that means rather
 * than saying it again.
 *
 * An instance bundle gets a place of its own, so it can simply be pointed at.
 * A bundle that turns modules on has put them in the menu, and says which. A
 * skin bundle that does neither needs the opposite said out loud, because a
 * person who goes looking for a nav entry will not find one and will
 * reasonably conclude the install failed.
 */
export function installHeadline(s: BundleInstallSummary, names?: ModuleNames): string {
  if (s.kind === "instance" && s.instance) {
    return s.instance_existed
      ? `It was already set up, with its own ${prettyModule(s.instance)} table.`
      : `It has its own ${prettyModule(s.instance)} table.`;
  }
  if (s.modules_enabled.length > 0) {
    return `It turned on ${listed(s.modules_enabled.map((m) => moduleName(m, names)))}, each in your menu.`;
  }
  const where = s.module ? moduleName(s.module, names) : "what you already have";
  return `It adds to ${where} rather than making a table of its own, so there is no new entry in the nav.`;
}

/**
 * Every change worth listing, in the order a person would look for them.
 *
 * Deliberately silent about a count of zero: "0 automations" is noise, and a
 * list of nothings reads as a failed install.
 */
export function installChanges(s: BundleInstallSummary, names?: ModuleNames): InstallChange[] {
  const out: InstallChange[] = [];
  if (s.kind === "instance" && s.instance) {
    out.push({
      text: s.instance_existed ? `The ${prettyModule(s.instance)} table you already had` : `${withArticle(prettyModule(s.instance))} table`.replace(/^a/, "A"),
      href: `/instances/${s.instance}`,
      linkLabel: `Open ${prettyModule(s.instance)}`,
    });
  }
  if (s.fields > 0) {
    const where = s.module ? ` on ${moduleName(s.module, names)}` : "";
    out.push({
      text: `${plural(s.fields, "field")}${where}`,
      ...(s.module ? { href: `/${s.module}`, linkLabel: `Open ${moduleName(s.module, names)}` } : {}),
    });
  }
  if (s.wires > 0) {
    out.push({
      // Named for what they do, since nothing on screen shows them until one
      // fires - which is exactly why they get a link.
      text: `${plural(s.wires, "automation")}, which run on their own`,
      href: "/wires",
      linkLabel: "See the wires",
    });
  }
  if (s.catalogs > 0) {
    out.push({ text: plural(s.catalogs, "catalog") });
  }
  if (s.closed_views?.length) {
    out.push({ text: `For owners and admins only, until you choose who they are for: ${listed(s.closed_views)}` });
  }
  if (s.modules_enabled.length > 0) {
    out.push({
      text: `Turned on ${listed(s.modules_enabled.map((m) => moduleName(m, names)))}`,
    });
  }
  return out;
}

/**
 * The same thing in one line, for a toast - where a list would not fit and the
 * user is in the middle of doing something else.
 *
 * Returns null when there is genuinely nothing to report, so a caller can stay
 * quiet rather than say "changed nothing".
 */
/** Whether the install made the table the item went into, not found it there:
 *  only then may a filing call that table new (#9484). */
export function installMadeTheTable(s: BundleInstallSummary | null | undefined): boolean {
  return !!s && s.kind === "instance" && !!s.instance && !s.instance_existed;
}

export function installToastLine(s: BundleInstallSummary): string | null {
  const bits: string[] = [];
  // What the install DID, never the plan: a table it found already there is
  // not one it added, and saying so is the whole point of reporting (#2919).
  if (s.kind === "instance" && s.instance && !s.instance_existed) bits.push(`${withArticle(prettyModule(s.instance))} table`);
  if (s.fields > 0) bits.push(plural(s.fields, "field"));
  if (s.wires > 0) bits.push(plural(s.wires, "automation"));
  if (s.kind === "instance" && s.instance && s.instance_existed) {
    return bits.length ? `${s.bundle} was already installed; it added ${joined(bits)}.` : `${s.bundle} was already installed.`;
  }
  if (!bits.length) return null;
  const where = s.kind === "skin" && s.module ? ` to ${prettyModule(s.module)}` : "";
  return `${s.bundle} added ${joined(bits)}${where}.`;
}

function joined(bits: string[]): string {
  const rest = [...bits];
  const last = rest.pop()!;
  return rest.length ? `${rest.join(", ")} and ${last}` : last;
}
