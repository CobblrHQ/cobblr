// Which page of an app is open, kept in the address (#10296): a reload, a bookmark and a tablet that starts again
// all come back to it.
import type { AppPage } from "./api";

/** An app's path under its workspace, at one of its pages. */
export function appPagePath(appSlug: string, page?: string | null): string {
  return `/app/${encodeURIComponent(appSlug)}${page ? `/${encodeURIComponent(page)}` : ""}`;
}

/** The page an address names. One that was renamed or removed opens the first, silently: the bookmark still opens the app. */
export function pageIndexOf(pages: readonly Pick<AppPage, "slug">[], named: string | null | undefined): number {
  return Math.max(0, pages.findIndex((p) => p.slug === named));
}

/** What `cobblr.page()` tells a custom block. */
export interface AppPageFacts {
  slug: string;
  title: string;
  index: number;
  pages: Array<{ slug: string; title: string }>;
}
export function pageFacts(pages: readonly Pick<AppPage, "slug" | "title">[], index: number): AppPageFacts | null {
  const page = pages[index];
  return page ? { slug: page.slug, title: page.title, index, pages: pages.map((p) => ({ slug: p.slug, title: p.title })) } : null;
}
