import { googleGatewayConfig } from "./google-config";

export function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function invokeGoogleDispatch(proof: string) {
  const config = googleGatewayConfig();
  if (!config) return;
  const response = await fetch("https://actions.do-ai.run/tools/invoke", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(65_000),
    headers: {
      Authorization: "Bearer " + config.token,
      "Content-Type": "application/json",
      "X-Endpoint-Id": config.endpoint,
      "X-Actor-Id": "sammy-google-workspace",
    },
    body: JSON.stringify({ tools: [{ tool: config.tool, arguments: { approval: proof } }] }),
  });
  await response.body?.cancel();
}
