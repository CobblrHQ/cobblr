// The helper carries no Claude Code: it installs the pinned version on start.
// What would be expensive if wrong: a container that downloads on every start
// (or cannot start offline), a half install that counts as installed, and a
// person told nothing while it downloads. Real npm, a stand-in package.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { worn } from "../../scripts/lib/load-factor.mjs";
import { causeOf, claudeInstall, NEEDED_FLAGS } from "./install.mjs";
import { claudeArgs } from "./lib.mjs";

vi.setConfig({ testTimeout: worn(60_000), hookTimeout: worn(60_000) });

const VERSION = "2.1.357";
const scratch = mkdtempSync(join(tmpdir(), "claude-install-"));
let tarball = "";
const quiet = () => {};
const env = { PATH: process.env.PATH, HOME: scratch, CLAUDE_CODE_OAUTH_TOKEN: "never-handed-to-npm" };
const settled = (install, status) => vi.waitFor(() => expect(install.state().status).toBe(status), { timeout: worn(45_000), interval: 100 });

beforeAll(() => {
  const pkg = join(scratch, "src", "package");
  mkdirSync(pkg, { recursive: true });
  copyFileSync(fileURLToPath(new URL("./testing/fake-claude.mjs", import.meta.url)), join(pkg, "fake-claude.mjs"));
  chmodSync(join(pkg, "fake-claude.mjs"), 0o755);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: VERSION, type: "module", bin: { claude: "fake-claude.mjs" } }));
  tarball = join(scratch, "claude.tgz");
  execFileSync("tar", ["-C", join(scratch, "src"), "-czf", tarball, "package"]);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const tool = (name, body) => {
  const file = join(scratch, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

describe("installing the pinned Claude Code", () => {
  it("installs it once, then starts from what is there without npm", async () => {
    const dir = join(scratch, "a");
    const first = claudeInstall({ dir, version: VERSION, spec: tarball, env, log: quiet });
    expect(first.state().status).toBe("downloading");
    await settled(first, "ready");
    expect(readdirSync(dir)).toEqual([VERSION]);
    expect(execFileSync(first.state().bin, ["--version"], { encoding: "utf8" })).toContain(VERSION);
    expect(claudeInstall({ dir, version: VERSION, env, npm: "/bin/false", log: quiet }).state().status).toBe("ready");
  });

  it("never counts a half install, and replaces what is left of one and of an older version", async () => {
    const dir = join(scratch, "b");
    for (const left of [`.partial-${VERSION}/bin`, `${VERSION}/bin`, "2.0.0/bin", "not-ours"]) mkdirSync(join(dir, left), { recursive: true });
    writeFileSync(join(dir, VERSION, "bin", "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const install = claudeInstall({ dir, version: VERSION, spec: tarball, env, log: quiet });
    expect(install.state().status).toBe("downloading");
    await settled(install, "ready");
    expect(readdirSync(dir).sort()).toEqual([VERSION, "not-ours"]);
  });

  it("says why a download failed, leaves nothing behind, and tries again", async () => {
    const dir = join(scratch, "c");
    const flag = join(scratch, "online");
    const npm = tool("npm-offline", `[ -f ${flag} ] && exec npm "$@"\nenv | grep -q OAUTH && echo leaked >&2\necho 'npm error code ENOTFOUND' >&2\nexit 1`);
    const lines = [];
    const install = claudeInstall({ dir, version: VERSION, spec: tarball, env, npm, retryMs: [200], log: (l) => lines.push(l) });
    await settled(install, "failed");
    expect(install.state().cause).toBe("offline");
    expect(readdirSync(dir)).toEqual([]);
    expect(lines.join("\n")).toContain("is this computer online?");
    expect(lines.join("\n")).not.toContain("leaked");
    writeFileSync(flag, "");
    await settled(install, "ready");
  });

  it("refuses a version that answers as another one", async () => {
    const dir = join(scratch, "d");
    const install = claudeInstall({ dir, version: "9.9.9", spec: tarball, env, retryMs: [worn(600_000)], log: quiet });
    await settled(install, "failed");
    install.stop();
    expect(existsSync(join(dir, "9.9.9"))).toBe(false);
  });

  it("names a full disk, a folder it cannot write and a version that is none", () => {
    expect(causeOf("npm error ENOSPC: no space left on device")).toBe("disk_full");
    expect(causeOf("EROFS: read-only file system, mkdir '/opt/claude-cli'")).toBe("no_place");
    expect(causeOf("npm error code ETARGET")).toBe("no_such_version");
    expect(claudeInstall({ dir: join(scratch, "e"), version: "latest", env, log: quiet }).state()).toEqual({ status: "failed", cause: "no_such_version" });
  });

  it("asks a version for every flag a run passes", () => {
    const args = claudeArgs({ streaming: true, model: "sonnet", withRead: true, mcpConfigPath: "x", allowedTools: "y" });
    const json = claudeArgs({ model: "sonnet" });
    for (const flag of [...args, ...json].filter((a) => a.startsWith("--"))) expect(NEEDED_FLAGS).toContain(flag);
  });
});
