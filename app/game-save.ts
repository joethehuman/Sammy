import { batteryRamSize } from "../lib/game-cartridge";

// Keep a per-tab recovery copy until the server acknowledges the exact bytes.
// Other devices use the server's revision so late writes cannot replace progress.
export type SaveIssue = "offline" | "conflict" | null;
type Draft = { tag: string; bytes: string };

function encode(bytes: Uint8Array) {
  let result = "";
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(result);
}

function readDraft(key: string): Draft | null {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return draft &&
      typeof draft.bytes === "string" &&
      draft.bytes.length <= 180_000 &&
      /^"\d+"$/.test(draft.tag)
      ? draft
      : null;
  } catch {
    return null;
  }
}

export class GameSave {
  private pending?: Uint8Array<ArrayBuffer>;
  private timer?: ReturnType<typeof setTimeout>;
  private sending = false;
  private closed = false;
  private issue: SaveIssue = null;
  private written = "";

  private constructor(
    private url: string,
    private tag: string,
    private ramSize: number,
    private notify: (issue: SaveIssue) => void,
  ) {}
  private get key() {
    return "sammy:cartridge:" + this.url;
  }

  static async load(
    url: string,
    signal: AbortSignal,
    notify: (issue: SaveIssue) => void,
    rom: Promise<ArrayBuffer>,
  ) {
    const header = new Uint8Array(await rom);
    const ramSize = batteryRamSize(header[0x147], header[0x149]);
    if (!ramSize) return { sync: new GameSave(url, '"0"', 0, notify), bytes: new ArrayBuffer(0) };
    const response = await fetch(url, { signal, cache: "no-store" });
    const tag = response.headers.get("ETag");
    if (!response.ok || !tag || !/^"\d+"$/.test(tag)) throw Error("Cartridge save unavailable");
    const sync = new GameSave(url, tag, ramSize, notify);
    let bytes = await response.arrayBuffer();
    const draft = readDraft(sync.key);
    if (draft) {
      sync.written = JSON.stringify(draft);
      if (draft.bytes === encode(new Uint8Array(bytes))) sync.clearRecovery();
      else {
        let previous: Uint8Array<ArrayBuffer> | undefined;
        try {
          previous = Uint8Array.from(atob(draft.bytes), (c) => c.charCodeAt(0));
        } catch {}
        if (!previous?.length || previous.length !== ramSize) {
          sync.clearRecovery();
          return { sync, bytes };
        }
        sync.pending = previous;
        if (draft.tag === tag) {
          bytes = previous.buffer;
          sync.schedule();
        } else sync.setIssue("conflict");
      }
    }
    return { sync, bytes };
  }

  changed(bytes: ArrayBuffer) {
    if (!this.ramSize || bytes.byteLength !== this.ramSize || this.issue === "conflict") return;
    this.pending = new Uint8Array(bytes);
    this.schedule();
  }

  private schedule(delay = 750) {
    if (this.timer || this.sending || this.closed || this.issue === "conflict") return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
  }

  private setIssue(issue: SaveIssue) {
    this.issue = issue;
    if (!this.closed) this.notify(issue);
  }

  private remember() {
    if (!this.pending) return;
    this.written = JSON.stringify({ tag: this.tag, bytes: encode(this.pending) });
    try {
      sessionStorage.setItem(this.key, this.written);
    } catch {
      /* Storage may be disabled. */
    }
  }

  private clearRecovery() {
    try {
      if (sessionStorage.getItem(this.key) === this.written) sessionStorage.removeItem(this.key);
    } catch {}
  }

  async flush() {
    if (this.issue === "conflict" || !this.pending) return;
    this.remember();
    if (this.sending) return;
    this.sending = true;
    const payload = this.pending;
    try {
      let response = await fetch(this.url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "If-Match": this.tag },
        body: payload,
        keepalive: payload.length <= 60_000,
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 412) {
        // A previous upload can succeed while its acknowledgement is lost.
        // Accept an identical server copy and keep the newer revision for the next write.
        response = await fetch(this.url, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw Error("Save unavailable");
        const cloud = new Uint8Array(await response.arrayBuffer());
        if (cloud.length !== payload.length || !cloud.every((byte, i) => byte === payload[i])) {
          this.remember();
          this.setIssue("conflict");
          return;
        }
      }
      const tag = response.headers.get("ETag");
      if (!response.ok || !tag || !/^"\d+"$/.test(tag)) throw Error("Save unavailable");
      this.tag = tag;
      this.setIssue(null);
      if (this.pending === payload) {
        this.pending = undefined;
        this.clearRecovery();
      } else this.remember();
    } catch {
      this.setIssue("offline");
    } finally {
      this.sending = false;
      if (this.closed && !this.issue && this.pending) void this.flush();
      else if (this.pending) this.schedule(this.issue === "offline" ? 5000 : 750);
    }
  }

  backup() {
    return this.pending ? new Blob([this.pending], { type: "application/octet-stream" }) : undefined;
  }
  useCloud() {
    this.clearRecovery();
    this.pending = undefined;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    void this.flush();
  }
}
