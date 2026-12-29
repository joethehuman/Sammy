import assert from "node:assert/strict";
import { test } from "node:test";
import { GameSave, type SaveIssue } from "./game-save";

const url = "/api/chat-files/game/game-save?profile=member";
const signal = new AbortController().signal;
const rom = new Uint8Array(32768);
rom[0x147] = 0x1b;
rom[0x149] = 2;
const cartridge = Promise.resolve(rom.buffer);
const ram = (value: number) => new Uint8Array(8192).fill(value).buffer;

function storage(t: { after: (fn: () => void) => unknown }) {
  const items = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  return items;
}

test("conflicting writes keep the newest local bytes and leave the winning cloud revision intact", async (t) => {
  const drafts = storage(t);
  const issues: SaveIssue[] = [];
  let finish!: (r: Response) => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (!init.method) return new Response(null, { headers: { ETag: '"2"' } });
    assert.deepEqual(init.headers, { "Content-Type": "application/octet-stream", "If-Match": '"2"' });
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  const { sync } = await GameSave.load(url, signal, (v) => issues.push(v), cartridge);
  sync.changed(ram(1));
  const writing = sync.flush();
  sync.changed(ram(9));
  finish(new Response(null, { status: 412 }));
  await writing;
  assert.deepEqual(issues, ["conflict"]);
  assert.deepEqual(await sync.backup()?.arrayBuffer(), ram(9));
  assert.equal(JSON.parse([...drafts.values()][0]).bytes, Buffer.from(ram(9)).toString("base64"));
  sync.useCloud();
  sync.close();
  assert.equal(drafts.size, 0);
});

test("a pending tab save resumes against its original cloud revision; corrupt tab data falls back to the server", async (t) => {
  const drafts = storage(t);
  const key = "sammy:cartridge:" + url;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method) return new Response(null, { status: 204, headers: { ETag: '"4"' } });
    return new Response(ram(3), { headers: { ETag: '"3"' } });
  });
  for (const bytes of ["~invalid", "YQ==", Buffer.from(ram(5)).toString("base64")]) {
    drafts.set(key, JSON.stringify({ tag: '"3"', bytes }));
    const { sync, bytes: loaded } = await GameSave.load(url, signal, () => {}, cartridge);
    assert.deepEqual(loaded, ram(bytes.length > 16 ? 5 : 3));
    await sync.flush();
    sync.close();
    assert.equal(drafts.size, 0);
  }
});

test("a lost acknowledgement recovers an identical cloud copy without claiming a conflict", async (t) => {
  const drafts = storage(t);
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method) return new Response(null, { status: 412 });
    reads++;
    return reads === 1
      ? new Response(null, { headers: { ETag: '"0"' } })
      : new Response(ram(7), { headers: { ETag: '"1"' } });
  });
  const issues: SaveIssue[] = [];
  const { sync } = await GameSave.load(url, signal, (v) => issues.push(v), cartridge);
  sync.changed(ram(7));
  await sync.flush();
  sync.close();
  assert.equal(drafts.size, 0);
  assert.deepEqual(issues, [null]);
});

test("a cartridge with volatile RAM plays without accessing cloud or tab saves", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected cloud access");
  });
  const cart = rom.slice();
  cart[0x147] = 0x1a; // MBC5 with RAM, no battery
  const { sync, bytes } = await GameSave.load(url, signal, () => {}, Promise.resolve(cart.buffer));
  assert.equal(bytes.byteLength, 0);
  sync.changed(ram(1));
  assert.equal(sync.backup(), undefined);
});
