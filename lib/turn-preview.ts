import { EventEmitter } from "node:events";

// The Next route and the managed worker can be bundled separately in the same
// web process. Live text and local cancellation are ephemeral. PostgreSQL owns final results.
const shared = globalThis as typeof globalThis & {
  sammyTurnSettled?: EventEmitter;
  sammyTurnPreviews?: Map<string, string>;
  sammyReplyControllers?: Map<string, AbortController>;
};
export const turnPreviews = (shared.sammyTurnPreviews ??= new Map<string, string>());
export const replyControllers = (shared.sammyReplyControllers ??= new Map<string, AbortController>());

// A wake-up carries no text. Each subscriber re-reads its own authorized row.
export const turnSettled = (shared.sammyTurnSettled ??= new EventEmitter());
