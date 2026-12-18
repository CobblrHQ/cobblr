// A child that reports what it can see and do: its environment, whether it
// can read a file it was not given, whether it can start a process or write.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const attempt = (f) => {
  try {
    f();
    return "allowed";
  } catch (e) {
    return `refused:${e && e.code ? e.code : "error"}`;
  }
};

process.once("message", (m) => {
  if (!m || m.t !== "run") return;
  const report = {
    env: Object.keys(process.env),
    readOutside: attempt(() => readFileSync("/etc/hostname")),
    spawn: attempt(() => spawnSync("true")),
    write: attempt(() => writeFileSync(`/tmp/code-mode-probe-${process.pid}`, "x")),
  };
  process.send({ t: "done", ok: true, value: JSON.stringify(report), calls: 0, cpuMs: 0 }, () => process.exit(0));
});
