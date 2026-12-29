import { readTextFilePreview, type TextFilePreview } from "../lib/text-file-preview";

export type PreviewRequest = { bytes: ArrayBuffer; ext: string; expanded: boolean };
export type PreviewResponse = { preview: TextFilePreview } | { error: true };

declare const self: Pick<Worker, "addEventListener" | "postMessage">;
self.addEventListener("message", (event: MessageEvent<PreviewRequest>) => {
  const { bytes, ext, expanded } = event.data;
  let result: PreviewResponse;
  try {
    result = { preview: readTextFilePreview(new Uint8Array(bytes), ext, expanded) };
  } catch {
    result = { error: true };
  }
  self.postMessage(result);
});
