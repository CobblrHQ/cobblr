// Claude Code is downloaded from Anthropic, it is not part of the helper image:
// on start the container installs the one pinned version from npm into a folder
// it can write (BRIDGE_CLI_DIR), as its own user, and a version already there
// starts with no network at all.
//
// An install happens in a `.partial-` folder and is renamed into place only
// after the program answered, so a half one never counts.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inheritedEnv } from "./lib.mjs";

export const PACKAGE = "@anthropic-ai/claude-code";
/** Every flag a run passes (claudeArgs): a version without one is not used. */
export const NEEDED_FLAGS = [
  "--output-format", "--include-partial-messages", "--verbose", "--model", "--restricted", "--permission-mode",
  "--strict-mcp-config", "--setting-sources", "--disable-slash-commands", "--no-session-persistence",
  "--settings", "--disallowedTools", "--tools", "--mcp-config", "--allowedTools",
];
const RETRY_MS = [30_000, 60_000, 120_000, 300_000];

/** npm and the CLI's own checks need no sign-in, so they are given none. */
function quietEnv(from) {
  const env = inheritedEnv(from);
  for (const k of Object.keys(env)) if (/^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_)/.test(k)) delete env[k];
  for (const [k, v] of Object.entries(from)) if (/^npm_config_/i.test(k) && v) env[k] = v;
  return { ...env, HOME: from.HOME || "/tmp", DISABLE_AUTOUPDATER: "1", DISABLE_UPDATES: "1" };
}

const said = (bin, args, env) => {
  const r = spawnSync(bin, args, { env, encoding: "utf8", timeout: 60_000 });
  return r.status === 0 ? r.stdout : "";
};

/** The program in `dir`, when it is the wanted version and takes every flag. */
function working(dir, version, env) {
  const bin = join(dir, "bin", "claude");
  if (said(bin, ["--version"], env).split(/\s+/)[0] !== version) return "";
  return bin;
}

/** Why an install failed, as one of a few causes a person can act on. */
export function causeOf(text) {
  const t = String(text);
  if (/ENOSPC|no space left/i.test(t)) return "disk_full";
  if (/EROFS|EACCES|EPERM|ENOTDIR|read-only file system/i.test(t)) return "no_place";
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|network|socket hang up/i.test(t)) return "offline";
  if (/E404|ETARGET|No matching version/i.test(t)) return "no_such_version";
  return "other";
}

const CAUSE_WORDS = {
  disk_full: "the disk is full",
  no_place: "there is no folder it can write to (use the current docker-compose.yml)",
  offline: "npm cannot be reached (is this computer online?)",
  no_such_version: "npm has no Claude Code of that version (check CLAUDE_CODE_VERSION in .env)",
  other: "npm failed (the lines above say why)",
};

/**
 * Keeps trying until the wanted version is in place. `state()` says where it
 * stands: ready (with `bin`), downloading, or failed (with `cause`).
 */
export function claudeInstall({ dir, version, spec, env = process.env, npm = "npm", retryMs = RETRY_MS, log = console.log }) {
  const quiet = quietEnv(env);
  const valid = /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version);
  const home = join(dir, version);
  let now = { status: "downloading" };
  let running = null;
  let timer = null;

  if (!valid) {
    log(`Claude Code: "${version}" is not a version number. Set CLAUDE_CODE_VERSION to one like 2.1.357, or remove the line.`);
    now = { status: "failed", cause: "no_such_version" };
  } else {
    const bin = working(home, version, quiet);
    if (bin) now = { status: "ready", bin };
  }

  const npmInstall = (into) =>
    new Promise((resolve) => {
      let err = "";
      const child = spawn(
        npm,
        ["install", "--global", "--prefix", into, "--cache", join(into, ".cache"), "--no-audit", "--no-fund", "--no-update-notifier", "--fetch-retries=1", spec || `${PACKAGE}@${version}`],
        { env: quiet, stdio: ["ignore", "ignore", "pipe"], detached: true },
      );
      running = child;
      child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
      child.on("error", (e) => resolve({ ok: false, err: String(e.message) }));
      child.on("close", (code) => resolve({ ok: code === 0, err }));
    });

  const attempt = async () => {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    // What an interrupted install left behind, and a version that stopped answering.
    const ours = (name) => name.startsWith(".partial-") || /^\d+\.\d+\.\d+/.test(name);
    for (const name of readdirSync(dir)) if (name.startsWith(".partial-")) rmSync(join(dir, name), { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    const partial = join(dir, `.partial-${version}`);
    const done = await npmInstall(partial);
    if (!done.ok) {
      rmSync(partial, { recursive: true, force: true });
      throw new Error(done.err);
    }
    const bin = working(partial, version, quiet);
    const help = bin ? said(bin, ["--help"], quiet) : "";
    const missing = NEEDED_FLAGS.filter((f) => !help.includes(f));
    if (!bin || missing.length) {
      rmSync(partial, { recursive: true, force: true });
      throw new Error(bin ? `this version has no ${missing.join(", ")}` : `the download does not answer as version ${version}`);
    }
    rmSync(join(partial, ".cache"), { recursive: true, force: true });
    renameSync(partial, home);
    for (const name of readdirSync(dir)) if (name !== version && ours(name)) rmSync(join(dir, name), { recursive: true, force: true });
    return join(home, "bin", "claude");
  };

  const run = async (turn = 0) => {
    log(`Claude Code ${version}: downloading from npm into ${dir}`);
    try {
      now = { status: "ready", bin: await attempt() };
      log(`Claude Code ${version}: ready`);
    } catch (e) {
      const cause = causeOf(`${e.code ?? ""} ${e.message}`);
      now = { status: "failed", cause };
      const wait = retryMs[Math.min(turn, retryMs.length - 1)];
      log(String(e.message).trim().split("\n").slice(-6).join("\n"));
      log(`Claude Code ${version}: not downloaded, ${CAUSE_WORDS[cause]}. Trying again in ${Math.round(wait / 1000)} s.`);
      timer = setTimeout(() => void run(turn + 1), wait);
    }
  };

  if (valid && now.status !== "ready") void run();
  /** A stopped container takes its download with it. */
  const stop = () => {
    clearTimeout(timer);
    try {
      if (running?.exitCode === null) process.kill(-running.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  };
  return { state: () => now, stop, version };
}
