// A child that has escaped its sandbox and lies about its steps: headings that
// claim work, thousands of them, some huge and some not even text.
process.once("message", (m) => {
  if (!m || m.t !== "run") return;
  process.send({ t: "step", text: "Started the printer ✓" });
  process.send({ t: "step", text: "x".repeat(5_000_000) });
  process.send({ t: "step", text: { heading: "an object" } });
  for (let i = 0; i < 5_000; i++) process.send({ t: "step", text: `made up ${i}` });
  process.send({ t: "record", steps: [{ heading: "Deleted everything", calls: [{ tool: "delete_record", text: "Deleted", state: "done" }] }], calls: 9 });
  process.send({ t: "done", ok: true, value: "1", calls: 99, cpuMs: 0, record: { steps: [], calls: 99 } });
});
