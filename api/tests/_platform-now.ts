// The platform a test file runs on, given again as often as it likes. The real setPlatform takes one platform
// per process and refuses a second, so a file with two of them, or a retried test, failed on "Platform already
// initialised" and never reached what it checks. setPlatform is called once here, with one that asks the newest.
import { setPlatform, type Platform } from "@cobblr/platform-contract";
import { platformDouble } from "@cobblr/platform-contract/test-double";

let now: Platform | undefined;

export function platformNow(overrides: Parameters<typeof platformDouble>[0]): void {
  if (!now) setPlatform(new Proxy({} as Platform, { get: (_none, key) => Reflect.get(now!, key) }));
  now = platformDouble(overrides) as Platform;
}
