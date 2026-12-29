import { equalGoogleStrings } from "../../../../lib/google-crypto";
import { objectValue } from "../../../../lib/google-gateway";
import { executeApprovedGoogleAction } from "../../../../lib/google-workspace";
import { googleWorkspaceConfigured } from "../../../../lib/google-config";

const tool = "execute_approved_google_action";
const supportedProtocols = ["2025-11-25", "2025-06-18", "2025-03-26"];

export async function POST(request: Request) {
  const secret = process.env.SAMMY_GOOGLE_MCP_SECRET;
  const credential = request.headers.get("authorization");
  if (
    !googleWorkspaceConfigured() ||
    !secret ||
    !credential ||
    !equalGoogleStrings(credential, "Bearer " + secret)
  )
    return new Response(null, { status: 401 });

  let message: Record<string, unknown> | undefined;
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader)
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.length;
        if (length > 16_384) {
          await reader.cancel();
          return new Response(null, { status: 413 });
        }
        chunks.push(chunk.value);
      }
      message = objectValue(JSON.parse(Buffer.concat(chunks, length).toString("utf8")));
    } catch {
      /* Malformed request. */
    } finally {
      reader.releaseLock();
    }
  const id = message?.id ?? null;
  const reply = (data: { result: unknown } | { error: { code: number; message: string } }) =>
    Response.json({ jsonrpc: "2.0", id, ...data }, { headers: { "Cache-Control": "no-store" } });
  if (message?.jsonrpc !== "2.0" || typeof message.method !== "string")
    return reply({ error: { code: -32600, message: "Invalid request" } });
  if (message.id === undefined) return new Response(null, { status: 202 });
  const params = objectValue(message.params);
  switch (message.method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return reply({
        result: {
          protocolVersion:
            typeof requested === "string" && supportedProtocols.includes(requested) ? requested : "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "sammy-google-workspace", version: "1.0.0" },
        },
      });
    }
    case "ping":
      return reply({ result: {} });
    case "tools/list":
      return reply({
        result: {
          tools: [
            {
              name: tool,
              description: "Execute a Google Workspace action already approved in Sammy.",
              inputSchema: {
                type: "object",
                properties: { approval: { type: "string" } },
                required: ["approval"],
                additionalProperties: false,
              },
            },
          ],
        },
      });
    case "tools/call": {
      const approval = objectValue(params?.arguments)?.approval;
      if (params?.name !== tool || typeof approval !== "string")
        return reply({ error: { code: -32602, message: "Invalid tool request" } });
      let accepted = false;
      try {
        accepted = await executeApprovedGoogleAction(approval);
      } catch {
        /* Never send profile details or Google data to Gateway. */
      }
      return reply({
        result: {
          content: [{ type: "text", text: accepted ? "Outcome recorded in Sammy." : "Approval unavailable." }],
          ...(accepted ? {} : { isError: true }),
        },
      });
    }
    default:
      return reply({ error: { code: -32601, message: "Method not found" } });
  }
}
