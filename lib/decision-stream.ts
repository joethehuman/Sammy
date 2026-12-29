import { isFamilyAnswer } from "./family-policy";

// Only expose the text field of an ordinary reply. A partial escape (including a
// split surrogate pair) waits for the next event. Tool arguments stay private.
export function sayPreview(content: string) {
  const plain = content.trimStart();
  // The action parser accepts direct prose. Hold all structured and fenced
  // prefixes (including a single opening backtick) until their type is known.
  if (plain && !/^[{[`]/u.test(plain)) return isFamilyAnswer(plain) ? plain : undefined;
  const match =
    /^\s*\{\s*"kind"\s*:\s*"say"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)/u.exec(
      content,
    );
  if (!match) return;
  try {
    const text = JSON.parse('"' + match[1] + '"')
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimStart();
    if (isFamilyAnswer(text)) return text as string;
  } catch {
    /* Wait for a well-formed string. */
  }
}

type Meter = (usage: unknown, id: unknown, model: unknown, tier?: unknown) => void;

// Returns the complete assistant text, or undefined when the provider stopped
// for any reason other than a finished reply (for example a token limit).
export async function readStreamContent(
  body: ReadableStream<Uint8Array>,
  onContent: (content: string) => void,
  meter?: Meter,
  limits = { content: 12_000, bytes: 512_000 },
  signal?: AbortSignal,
  format: "chat" | "responses" = "chat",
) {
  const reader = body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "",
    content = "",
    bytes = 0,
    finished = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limits.bytes) throw new Error("Oversize inference stream");
      buffer += decoder.decode(chunk.value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trimEnd();
        buffer = buffer.slice(end + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return finished ? content : undefined;
        const event = JSON.parse(data);
        if (event.error) throw new Error("Inference stream failed");
        let delta: unknown;
        if (format === "responses") {
          if (["response.failed", "response.incomplete", "response.completed"].includes(event.type)) {
            const result = event.response;
            if (result?.usage) meter?.(result.usage, result.id, result.model, result.service_tier);
            if (
              event.type !== "response.completed" ||
              result?.status !== "completed" ||
              result.error ||
              !Array.isArray(result.output)
            )
              return;
            // No built-in tools are enabled. Accept one finished message
            // only when its complete text matches the streamed bytes.
            const items = result.output.filter((item: { type: string }) => item.type !== "reasoning");
            const message = items[0],
              part = message?.content?.[0];
            return items.length === 1 &&
              message?.type === "message" &&
              message.role === "assistant" &&
              message.status === "completed" &&
              Array.isArray(message.content) &&
              message.content.length === 1 &&
              part?.type === "output_text" &&
              part.text === content
              ? content
              : undefined;
          }
          if (event.type === "response.output_text.delta") delta = event.delta;
        } else {
          if (event.usage) meter?.(event.usage, event.id, event.model, event.service_tier);
          const choice = event.choices?.[0];
          if (choice?.finish_reason === "stop") finished = true;
          delta = choice?.delta?.content;
        }
        if (typeof delta === "string") {
          content += delta;
          if (content.length > limits.content) throw new Error("Oversize decision");
          onContent(content);
        }
      }
    }
    return finished ? content : undefined;
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
