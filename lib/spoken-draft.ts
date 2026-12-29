import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { familyQuestion } from "./family-policy";

export class RevisedSpeech extends Error {
  constructor(readonly question: string) {
    super("Spoken request continued");
  }
}

// One household turn can contain several finalized transcription items. The
// first accepted decision seals its wording before a tool can acquire ownership.
export class SpokenDraft {
  private changes = new EventEmitter();
  private waiting = false;
  sealed = false;
  readonly id = randomUUID();

  constructor(public question: string) {}

  listening(value: boolean) {
    this.waiting = value;
    if (!value) this.changes.emit("settled");
  }

  append(text: string) {
    const question = familyQuestion(this.question + " " + text);
    if (this.sealed || !question) throw new Error("Spoken request unavailable");
    this.question = question;
  }

  async accept(question: string, signal: AbortSignal) {
    while (this.waiting && !this.sealed) await once(this.changes, "settled", { signal });
    signal.throwIfAborted();
    if (this.question !== question) throw new RevisedSpeech(this.question);
    this.sealed = true;
  }
}
