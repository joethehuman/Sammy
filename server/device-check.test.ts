import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { compressedUplink, decodeDeviceUplink } from "./device-uplink";
import { decodeVoiceBlock, encodeVoiceBlock } from "./voice-adpcm";
import { attachDevice } from "./sammy-device";

for (const compressed of [false, true])
  test("paired hardware check uses the real media path: " + (compressed ? "IMA" : "PCM"), async (t) => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => {
      for (const ws of server.clients) ws.terminate();
      server.close();
    });
    await once(server, "listening");
    const a = server.address();
    assert.ok(typeof a === "object" && a);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      mode: "managed" as const,
      quiet: false,
      games: false,
      game: undefined,
      avatar: "reef-blue" as const,
      voice: "balanced" as const,
      speed: 100,
    };
    let validations = 0;
    server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => {
          validations++;
          return binding;
        },
        call: () => {
          throw Error("Unexpected provider call");
        },
        note: () => {
          throw Error("Unexpected note");
        },
      }),
    );
    const client = new WebSocket("ws://127.0.0.1:" + a.port);
    const events = on(client, "message"),
      id = randomUUID();
    const next = async () => {
      const [data, binary] = (await events.next()).value!;
      return binary ? (data as Buffer) : JSON.parse(data.toString());
    };
    assert.equal((await next()).type, "ready");
    const codec = compressed ? { uplink: compressedUplink } : {};
    const send = (frame: Buffer) => client.send(compressed ? encodeVoiceBlock(frame) : frame);
    client.send(JSON.stringify({ type: "call.check", id, ...codec }));
    assert.deepEqual(await next(), { type: "call.ready", id, ...codec });
    client.send(JSON.stringify({ type: "call.start", id: randomUUID() }));
    assert.equal((await next()).reason, "busy");
    const frame = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) frame.writeInt16LE(i % 32 < 16 ? 1024 : -1024, i * 2);
    for (let i = 0; i < 50; i++) {
      send(frame);
      await sleep(20);
    }
    assert.equal((await next()).type, "reply.start");
    const uplink = (async () => {
      for (let i = 0; i < 90; i++) {
        send(i < 30 ? Buffer.alloc(640) : frame);
        await sleep(20);
      }
    })();
    const tone: Buffer[] = [];
    for (;;) {
      const event = await next();
      if (!Buffer.isBuffer(event)) {
        assert.equal(event.type, "reply.end");
        break;
      }
      tone.push(event);
    }
    const heard = Buffer.concat(tone);
    assert.equal(heard.length, 12800);
    assert(heard.some((byte) => byte !== 0));
    await uplink;
    assert.deepEqual(await next(), {
      type: "check.result",
      id,
      receivedBytes: 89600,
      signalSamples: 35200,
      silentSamples: 9600,
      ...(compressed ? { wireBytes: 22960 } : {}),
    });
    assert.equal((await next()).reason, "check_complete");
    assert.equal(validations, 1);
    await events.return?.();
    client.terminate();
  });

test("constant amplitude with the wrong sign cadence is rejected before tone playback", async () => {
  const { deviceCheck } = await import("./device-check");
  const { devicePlayback } = await import("./device-playback");
  let reason: string | undefined;
  const io = {
    id: randomUUID(),
    profile: randomUUID(),
    hash: Buffer.alloc(32),
    speed: 100,
    voice: "balanced" as const,
    event: () => {},
    finish: (why?: string) => {
      reason = why;
    },
    playback: devicePlayback(
      () => assert.fail(),
      () => assert.fail(),
    ),
  };
  const check = deviceCheck(io);
  const pcm = Buffer.alloc(640);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1024, i);
  check.audio(pcm);
  assert.equal(reason, "check_invalid_pcm");
  check.stop();
});

test("all mute transitions in independent IMA frames validate, malformed frames cannot become mic data", () => {
  const slice = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) slice.writeInt16LE(i % 32 < 16 ? 1024 : -1024, i * 2);
  for (let count = 1; count <= 6; count++)
    for (let mask = 0; mask < 2 ** count; mask++) {
      const src = Buffer.concat(
        Array.from({ length: count }, (_, j) => (mask & (1 << j) ? slice : Buffer.alloc(640))),
      );
      const encoded = encodeVoiceBlock(src);
      assert.deepEqual(decodeDeviceUplink(encoded, true), src);
      assert.deepEqual(decodeDeviceUplink(encoded, false), decodeVoiceBlock(encoded));
    }
  const valid = encodeVoiceBlock(slice);
  for (const index of [0, 2, 20, valid.length - 1]) {
    const corrupt = Buffer.from(valid);
    corrupt[index] ^= 128;
    assert.equal(decodeDeviceUplink(corrupt, true), undefined);
  }
  for (const bad of [
    valid.subarray(1),
    Buffer.alloc(2000),
    encodeVoiceBlock(Buffer.alloc(638)),
    Buffer.alloc(4),
  ]) {
    assert.equal(decodeDeviceUplink(bad, false), undefined);
  }
});

test("only a negotiated call decodes IMA into provider PCM; compressed notes never start", async (t) => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    mode: "managed" as const,
    quiet: false,
    games: false,
    game: undefined,
    avatar: "reef-blue" as const,
    voice: "balanced" as const,
    speed: 100,
  };
  const observed: Buffer[] = [];
  server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => binding,
      note: () => {
        throw Error("Unexpected note");
      },
      call: (io) => {
        io.event("call.ready");
        return { audio: (pcm) => observed.push(pcm), stop: async () => {} };
      },
    }),
  );
  const client = new WebSocket("ws://127.0.0.1:" + addr.port),
    events = on(client, "message");
  const next = async () => JSON.parse((await events.next()).value![0].toString());
  await next();
  const id = randomUUID();
  client.send(JSON.stringify({ type: "note.start", id, uplink: compressedUplink }));
  assert.equal((await next()).reason, "unsupported_uplink");
  client.send(JSON.stringify({ type: "call.start", id, uplink: compressedUplink }));
  assert.deepEqual(await next(), { type: "call.ready", id, uplink: compressedUplink });
  const speech = Buffer.alloc(1280);
  for (let i = 0; i < 640; i++) speech.writeInt16LE(Math.round(7000 * Math.sin(i / 13)), i * 2);
  const wire = encodeVoiceBlock(speech);
  client.send(wire);
  client.send(JSON.stringify({ type: "ping" }));
  assert.equal((await next()).type, "pong");
  assert.deepEqual(observed, [decodeVoiceBlock(wire)]);
  client.send(wire.subarray(0, 20));
  assert.equal((await next()).reason, "invalid_uplink");
  assert.equal(observed.length, 1);
  await events.return?.();
  client.terminate();
});

test("sustained socket fixture delivers both six-second phrases with the new playback negotiation and uplink holds", async (t) => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    mode: "managed" as const,
    quiet: false,
    games: false,
    game: undefined,
    avatar: "reef-blue" as const,
    voice: "balanced" as const,
    speed: 100,
  };
  server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => binding,
      note: () => {
        throw Error("Unexpected note");
      },
      call: () => {
        throw Error("Unexpected provider");
      },
    }),
  );
  const client = new WebSocket("ws://127.0.0.1:" + addr.port),
    events = on(client, "message"),
    id = randomUUID();
  const next = async () => {
    const [data, binary] = (await events.next()).value!;
    return binary ? (data as Buffer) : JSON.parse(data.toString());
  };
  await next();
  const formats = {
    uplink: compressedUplink,
    downlink: compressedUplink,
    checkVersion: 2,
    checkSnapshot: true,
    downlinkFrameSamples: 1280,
    livePlayout: 2,
  };
  client.send(JSON.stringify({ type: "call.check", id, ...formats }));
  assert.deepEqual(await next(), { type: "call.ready", id, ...formats });
  const square = Buffer.alloc(2560);
  for (let i = 0; i < 1280; i++) square.writeInt16LE(i % 32 < 16 ? 1024 : -1024, i * 2);
  const signal = encodeVoiceBlock(square),
    silence = encodeVoiceBlock(Buffer.alloc(2560));
  const start = performance.now();
  let mutedUntil = 0,
    rounds = 0,
    active = false,
    played = 0,
    roundBytes = 0,
    peak = 0;
  let tx = 0,
    wire = 0,
    wideFrames = 0;
  const backlog: Buffer[] = [];
  const timer = setInterval(() => {
    const now = performance.now(),
      elapsed = now - start;
    backlog.push(active || now < mutedUntil ? silence : signal);
    if ((elapsed > 2000 && elapsed < 2400) || (elapsed > 14000 && elapsed < 15550)) return;
    for (const packet of backlog.splice(0, 2)) {
      client.send(packet);
      tx += square.length;
      wire += packet.length;
    }
  }, 80);
  t.after(() => clearInterval(timer));
  for (;;) {
    const event = await next();
    if (Buffer.isBuffer(event)) {
      assert(active);
      const frame = decodeVoiceBlock(event)!;
      assert.ok(frame);
      assert([1280, 2560].includes(frame.length));
      if (frame.length === 2560) wideFrames++;
      roundBytes += frame.length;
      played += frame.length;
      for (let i = 0; i < frame.length; i += 2) peak = Math.max(peak, Math.abs(frame.readInt16LE(i)));
    } else if (event.type === "reply.start") {
      assert(!active);
      active = true;
      mutedUntil = performance.now() + 6300;
      roundBytes = 0;
      peak = 0;
      rounds++;
    } else if (event.type === "reply.end") {
      assert.equal(roundBytes, 192000);
      assert(peak > 1000);
      active = false;
    } else if (event.type === "check.snapshot") {
      client.send(
        JSON.stringify({
          type: "check.snapshot",
          id,
          tx,
          wire,
          rx: played,
          dac: played,
          under: 0,
          dacGapMs: 16,
        }),
      );
    } else if (event.type === "check.result") {
      assert.equal(rounds, 2);
      assert.equal(played, 384000);
      assert.equal(event.downlinkBytes, played);
      assert.equal(event.checkVersion, 2);
      assert(event.elapsedMs >= 25000);
      assert(event.maxInputGapMs >= 1300);
      assert(event.gapCount >= 1);
      assert(event.snapshotVerified);
      assert(wideFrames > 100);
    } else if (event.type === "call.ended") {
      assert.equal(event.reason, "check_complete");
      break;
    } else assert.fail("Unexpected control " + event.type);
  }
  clearInterval(timer);
  await events.return?.();
  client.terminate();
});

test("sustained diagnostic measures a recoverable microphone gap and waits for capture evidence", async () => {
  const { deviceCheck } = await import("./device-check"),
    { devicePlayback } = await import("./device-playback");
  let ended = "",
    stats: unknown;
  const check = deviceCheck(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      speed: 100,
      voice: "balanced",
      event: (type, payload) => {
        if (type === "check.stats") stats = payload;
      },
      finish: (reason) => {
        ended = reason!;
      },
      playback: devicePlayback(
        () => assert.fail(),
        () => assert.fail(),
      ),
    },
    true,
  );
  check.audio(Buffer.alloc(640));
  await sleep(1400);
  check.audio(Buffer.alloc(640));
  assert.equal(ended, "");
  check.stop();
  assert.ok(
    stats && typeof stats === "object" && "maxInputGapMs" in stats && Number(stats.maxInputGapMs) > 1300,
  );
});

test("ordered snapshot distinguishes delayed transport from lost samples or audible DAC gaps", async () => {
  const { validateBoardSnapshot: validate } = await import("./device-check");
  const counters = { tx: 880640, wire: 221536, rx: 384000, dac: 384000, under: 0, dacGapMs: 16 };
  const reason = (change: Record<string, unknown>) =>
    validate({ ...counters, ...change }, 880640, 221536, 384000, 384000).reason;
  assert.equal(reason({}), undefined);
  assert.equal(reason({ tx: 880000 }), "check_uplink_mismatch");
  assert.equal(reason({ wire: 221537 }), "check_uplink_mismatch");
  assert.equal(reason({ rx: 383999 }), "check_downlink_mismatch");
  assert.equal(reason({ dac: 383998 }), "check_downlink_mismatch");
  assert.equal(reason({ under: 1, dacGapMs: 438 }), "check_dac_gap");
  assert.equal(reason({ dacGapMs: 46 }), "check_dac_gap");
  assert.equal(reason({ under: -1 }), "check_snapshot_invalid");
  assert.equal(reason({ dacGapMs: "0" }), "check_snapshot_invalid");
  assert.equal(reason({ tx: 2 ** 54 }), "check_snapshot_invalid");
});
