#!/usr/bin/env node
// A stand-in for the `claude` CLI: it speaks the same envelope and says the
// same words on failure, and calls no model. The server's tests and the CI boot
// test run the real bridge in front of it. What it does is chosen by a
// `FAKE:<name>` word anywhere in the prompt. FAKE_CLAUDE_LOG, when set, gets
// one JSON file per run holding what the run was given.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

// What the real one's --help lists and the helper asks for (install.mjs).
const NEEDED_FLAGS = [
  "--output-format", "--include-partial-messages", "--verbose", "--model", "--restricted", "--permission-mode",
  "--strict-mcp-config", "--setting-sources", "--disable-slash-commands", "--no-session-persistence",
  "--settings", "--disallowedTools", "--tools", "--mcp-config", "--allowedTools",
];
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  // Installed as a stand-in package (CI's boot test), it answers as that version.
  let version = "0.0.0";
  try {
    version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
  } catch {
    /* run from the repo */
  }
  console.log(`${version} (fake Claude Code)`);
  process.exit(0);
}

if (argv[0] === "--help") {
  console.log(NEEDED_FLAGS.join("\n"));
  process.exit(0);
}

const prompt = readFileSync(0, "utf8");
const mode = /FAKE:([a-z-]+)/.exec(prompt)?.[1] ?? "ok";
const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const mcpPath = after("--mcp-config");

if (process.env.FAKE_CLAUDE_LOG) {
  writeFileSync(
    join(process.env.FAKE_CLAUDE_LOG, `${Date.now()}-${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      argv,
      prompt,
      cwd: process.cwd(),
      cwdFiles: readdirSync(process.cwd()),
      configDir: process.env.CLAUDE_CONFIG_DIR,
      configFiles: readdirSync(process.env.CLAUDE_CONFIG_DIR),
      envKeys: Object.keys(process.env),
      mcpPath,
      mcp: mcpPath ? JSON.parse(readFileSync(mcpPath, "utf8")) : null,
    }),
  );
}

const usage = { input_tokens: 3, output_tokens: 2 };
const done = (result, extra = {}, code = 0) => {
  process.stdout.write(
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result, usage, modelUsage: {}, ...extra }),
    () => process.exit(code),
  );
};
const fail = (words) => done(words, { is_error: true }, 1);

switch (mode) {
  case "logged-out":
    fail("Not logged in · Please run /login");
    break;
  case "expired":
    fail("Failed to authenticate: OAuth session expired and could not be refreshed");
    break;
  case "revoked":
    fail("Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.");
    break;
  case "weekly-limit":
    fail("You've hit your weekly limit · resets 9am (America/New_York)");
    break;
  case "session-limit":
    fail("You've hit your session limit · resets 3:45pm");
    break;
  case "refused-on-zero-exit":
    done("Failed to authenticate: OAuth session expired and could not be refreshed", { is_error: true });
    break;
  case "bad-model":
    fail("There's an issue with the selected model (claude-nope). It may not exist or you may not have access to it.");
    break;
  case "leaks-token":
    process.stderr.write(`boom ${process.env.CLAUDE_CODE_OAUTH_TOKEN}`, () => process.exit(1));
    break;
  case "hang": {
    // A grandchild that holds the pipe: killing only the CLI leaves the call open.
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["ignore", "inherit", "inherit"] });
    if (process.env.FAKE_CLAUDE_LOG) writeFileSync(join(process.env.FAKE_CLAUDE_LOG, "grandchild.pid"), String(child.pid));
    setInterval(() => {}, 1000);
    break;
  }
  case "fenced-json":
    done('Here is the answer:\n```json\n{"items":[{"name":"spool"}]}\n```');
    break;
  case "repair-json":
    done(prompt.includes("Your previous reply was not valid JSON") ? '{"items":[{"name":"spool"}]}' : '{"items":[');
    break;
  case "broken-json":
    done('{"items":[');
    break;
  case "slow":
    setTimeout(() => done("OK"), 600);
    break;
  default:
    done(after("--tools") === "Read" ? "Red" : "OK");
}
