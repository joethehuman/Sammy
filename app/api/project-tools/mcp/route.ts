import { boundedBytes } from "../../../../lib/family-inference";
import { objectValue } from "../../../../lib/google-gateway";
import { nativeProjectTools, runNativeProjectTool } from "../../../../lib/project-native-tools";
import { readProjectToolToken } from "../../../../lib/project-tool-token";

const headers = { "Cache-Control": "no-store" };
const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"];

export async function GET() {
  return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });
}

export async function POST(request: Request) {
  const wire = await boundedBytes(new Response(request.body, { headers: request.headers }), 80_000)
    .then((body) => objectValue(JSON.parse(body.toString())))
    .catch(() => undefined);
  const rpc = (result: unknown) => Response.json({ jsonrpc: "2.0", id: wire?.id ?? null, result }, { headers });
  const error = (code: number, message: string) =>
    Response.json({ jsonrpc: "2.0", id: wire?.id ?? null, error: { code, message } }, { headers });
  if (wire?.jsonrpc !== "2.0" || typeof wire.method !== "string") return error(-32600, "Invalid request");
  if (wire.id === undefined) return new Response(null, { status: 202, headers });
  const params = objectValue(wire.params);
  if (wire.method === "initialize") {
    const requested = params?.protocolVersion;
    return rpc({
      protocolVersion:
        typeof requested === "string" && protocols.includes(requested) ? requested : "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "sammy-project", version: "1.0.0" },
    });
  }
  if (wire.method === "ping") return rpc({});
  // The environment can discover public schemas before its live capability
  // is installed. Every operation involving a project requires that capability.
  if (wire.method === "tools/list") return rpc({ tools: nativeProjectTools });
  if (wire.method !== "tools/call") return error(-32601, "Method not found");
  const token = request.headers.get("authorization")?.match(/^Bearer ([^ ]+)$/i)?.[1];
  const capability = token && readProjectToolToken(token);
  if (!capability) return new Response(null, { status: 401, headers });
  const name = params?.name,
    args = objectValue(params?.arguments) ?? {};
  if (typeof name !== "string" || !nativeProjectTools.some((tool) => tool.name === name))
    return error(-32602, "Unknown project tool");
  const result = await runNativeProjectTool(capability, name, args).catch(() => ({
    error: "The tool could not finish. Continue with the available work or retry the tool.",
  }));
  return rpc({
    content: [{ type: "text", text: JSON.stringify(result) }],
    ...("error" in result && { isError: true }),
  });
}
