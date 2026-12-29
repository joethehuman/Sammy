// GPT-Live has separate output audio and transcript streams. Preserve their
// wire order until the current input revision owns the reply. Discarding a
// phrase must discard both streams, before history or review sees either.
export type WordTime = { start: number; end: number };
export type ReplyPacket = { pcm: Buffer; nonquiet: boolean } | ({ delta: string } & WordTime);

export class LiveReplyBuffer {
  readonly since = Date.now();
  readonly packets: ReplyPacket[] = [];
  private firstWord?: WordTime;
  private prior?: "request" | "farewell" | "other";
  private quietMs?: number;
  private punctuated = false;
  // Zero for a new reply, undefined if an amendment cut through a phrase.
  private onset: number | undefined = 0;

  amend(prior?: "request" | "farewell") {
    // A later sign-off cannot turn a reply that was already in flight
    // into its farewell, even when local routing missed the first request.
    if (!this.prior || prior === "request") this.prior = prior ?? "other";
    // Only a complete phrase and a real media pause BEFORE the last
    // correction can separate two answers. Never splice a delayed suffix.
    this.onset = this.punctuated && (this.quietMs ?? 0) >= 480 ? this.packets.length : undefined;
    this.firstWord = undefined;
  }

  push(packet: ReplyPacket) {
    if (this.packets.length >= 256) return false;
    if ("pcm" in packet) {
      if (packet.nonquiet) this.quietMs = 0;
      else if (this.quietMs !== undefined) this.quietMs += packet.pcm.length / 32;
    } else if (packet.delta.trim()) {
      if (/[\p{L}\p{N}]/u.test(packet.delta)) this.firstWord ??= packet;
      this.punctuated = /[.!?…]\s*$/.test(packet.delta);
    }
    this.packets.push(packet);
    return true;
  }

  // Live sometimes places both speakers in the exact same time interval.
  // Ignore a trailing punctuation delta when comparing the last words.
  private current(input?: WordTime) {
    const word = this.firstWord;
    return input && word && (word.start >= input.end || (word.start === input.start && word.end === input.end));
  }

  // On a failed check, a reply to a prefix cannot confirm the final request.
  predates(input?: WordTime) {
    return !!input && !!this.firstWord && this.firstWord.start < input.start;
  }

  // Overlap alone is common in ordinary conversation. For retractions
  // wait for the transcript timestamp if PCM arrived first.
  select(retracted: boolean, farewell: boolean, input?: WordTime): ReplyPacket[] | undefined {
    if (!retracted && (!this.prior || this.prior === (farewell ? "farewell" : "other"))) return this.packets;
    if (this.onset === undefined) return [];
    if (!this.firstWord) return retracted ? undefined : [];
    return this.current(input) ? this.packets.slice(this.onset) : [];
  }
}
