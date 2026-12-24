// A one-tool MCP server over HTTP, for the self-check and the tests: enough of
// the protocol for the CLI to list the tool and call it.
import { createServer } from "node:http";

export function mockMcp(word) {
  const seen = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(req.method === "DELETE" ? 200 : 405);
      return res.end();
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const msg = JSON.parse(raw || "{}");
      seen.push(msg.method);
      if (msg.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      const result =
        msg.method === "initialize"
          ? { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "self-check", version: "1" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "get_word", description: "Returns today's word.", inputSchema: { type: "object", properties: {} } }] }
            : msg.method === "tools/call"
              ? { content: [{ type: "text", text: word }] }
              : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/mcp`, seen, close: () => server.close() })),
  );
}
