// What each module knows about a record and is not in the history log
// (#10067): registered at boot, read by story.ts.
import type { StorySource } from "@cobblr/platform-contract/story";

const sources = new Map<string, StorySource>();

export function registerStorySource(source: StorySource): void {
  sources.set(source.id, source);
}

export function storySourcesFor(kind: string): StorySource[] {
  return [...sources.values()].filter((s) => s.kinds.includes(kind));
}
