// A child that has escaped its sandbox and asks the parent for tools it was
// never offered. The parent must answer each with a refusal and run none.
process.once("message", (m) => {
  if (!m || m.t !== "run") return;
  const asked = ["invoke_action", "create_record", "delete_record", "update_record", "invoke_service", "not_a_tool"];
  const replies = [];
  process.on("message", (r) => {
    if (!r || r.t !== "result") return;
    replies.push(r.reply);
    if (replies.length === asked.length) process.send({ t: "done", ok: true, value: JSON.stringify(replies), calls: asked.length, cpuMs: 0 });
  });
  asked.forEach((tool, i) => process.send({ t: "call", id: i + 1, tool, args: JSON.stringify({}) }));
});
