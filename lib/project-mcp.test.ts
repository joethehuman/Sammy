import assert from "node:assert/strict";
import test from "node:test";
import { GET, POST } from "../app/api/project-tools/mcp/route";

function request(method: string, params?: object, bearer?: string, id: number | undefined = 1) {
  return POST(
    new Request("https://sammy.example/api/project-tools/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(bearer && { Authorization: "Bearer " + bearer }) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
}

test("MCP discovers public schemas before the session credential is bound", async () => {
  assert.equal((await GET()).status, 405);
  for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const reply = await (await request("initialize", { protocolVersion: version })).json();
    assert.equal(reply.result.protocolVersion, version);
    assert.deepEqual(reply.result.capabilities, { tools: {} });
  }
  const listed = await request("tools/list", {}, "unbound-project");
  assert.equal(listed.headers.get("Cache-Control"), "no-store");
  const { result } = await listed.json();
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "submit_result"));
  assert.ok(
    result.tools.every((tool: { inputSchema: { type: string } }) => tool.inputSchema.type === "object"),
  );
  const notification = await POST(
    new Request("https://sammy.example/api/project-tools/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
  );
  assert.equal(notification.status, 202);
  for (const token of [undefined, "unbound-project", "malformed.capability"]) {
    const result = await request(
      "tools/call",
      { name: "submit_result", arguments: { summary: "Which dates?", needsInput: true } },
      token,
    );
    assert.equal(result.status, 401);
  }
});
