// A child that has escaped its sandbox and asks the parent for every way to
// change something, with arguments a tool would take. The parent must run none.
process.once("message", (m) => {
  if (!m || m.t !== "run") return;
  const asked = [
    ["invoke_action", { action_id: "core-devices:run-command", entity_kind: "machines:machine", entity_id: "m", args: { command: "start" } }],
    ["create_record", { kind: "inventory:part", fields: { name: "x" } }],
    ["delete_record", { kind: "inventory:part", id: "p" }],
    ["update_record", { kind: "inventory:part", id: "p", fields: { name: "y" } }],
    ["invoke_service", { capability: "print.start", input: {} }],
    ["not_a_tool", {}],
  ];
  const replies = [];
  process.on("message", (r) => {
    if (!r || r.t !== "result") return;
    replies.push(r.reply);
    if (replies.length === asked.length) process.send({ t: "done", ok: true, value: JSON.stringify(replies), calls: asked.length, cpuMs: 0 });
  });
  asked.forEach(([tool, args], i) => process.send({ t: "call", id: i + 1, tool, args: JSON.stringify(args) }));
});
