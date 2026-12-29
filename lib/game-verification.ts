import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { checkpointSources } from "./project-checkpoint";
import { downloadFile, sandboxExec, uploadFile } from "./workspace-sandbox";
import { prepareGameStudio } from "./game-studio";
import { privatePreview } from "./private-preview";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const buttonNames = new Set(["up", "down", "left", "right", "a", "b", "start", "select"]);
const frameSize = 160 * 144 * 4;

// The supported cartridge types are understood by the player. Cartridge capacity
// matches the 4 MiB Codex Cartridge. A revised title may use a new save signature.
export function inspectGameRom(rom: Buffer) {
  const size = rom[0x148],
    color = rom[0x143],
    mapper = rom[0x147];
  if (
    rom.length < 32768 ||
    size > 7 ||
    rom.length !== 32768 * 2 ** size ||
    ![0x80, 0xc0].includes(color) ||
    ![0, 1, 2, 3, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e].includes(mapper) ||
    rom[0x149] > 5
  )
    throw Error("Build a standard color-compatible cartridge of up to 4 MiB using ROM-only, MBC1 or MBC5.");
  const ram = rom[0x149];
  const noRam = [0, 1, 0x19, 0x1c].includes(mapper);
  const mbc1 = mapper >= 1 && mapper <= 3;
  if (
    (noRam && ram !== 0) ||
    (!noRam && ram === 0) ||
    (mapper === 0 && size !== 0) ||
    (mbc1 && (size > 6 || ram > 3)) ||
    (mapper >= 0x1c && ram === 4)
  )
    throw Error("The declared memory banks do not match the cartridge mapper.");
  // Validate the boot-ROM logo, header checksum and global checksum used by GBDK.
  const bootLogo =
    "ceed6666cc0d000b03730083000c000d0008111f8889000edccc6ee6ddddd999bbbb67636e0eecccdddc999fbbb9333e";
  let checksum = 0,
    global = 0;
  for (let i = 0x134; i <= 0x14c; i++) checksum = (checksum - rom[i] - 1) & 255;
  for (let i = 0; i < rom.length; i++) if (i !== 0x14e && i !== 0x14f) global = (global + rom[i]) & 65535;
  if (
    rom.subarray(0x104, 0x134).toString("hex") !== bootLogo ||
    checksum !== rom[0x14d] ||
    global !== rom.readUInt16BE(0x14e)
  )
    throw Error("The cartridge has an invalid boot logo or checksum. Rebuild it with the supplied toolchain.");
  return {
    bytes: rom.length,
    sha256: hash(rom),
    title: rom
      .subarray(0x134, 0x143)
      .toString("latin1")
      .replace(/\x00.*$/s, ""),
    color: color === 0xc0 ? "Color only" : "Color compatible",
    mapper,
    ramCode: rom[0x149],
  };
}

type Step = { buttons: string[]; frames: number; capture?: boolean };
export function readGameReplay(bytes: Buffer, path = "game/playtest.json"): Step[] {
  const invalid = () =>
    Error(
      `${path} needs a JSON array of at least two steps with a buttons array and 1–600 frames per step. Include a button press, keep the trace within 4800 frames and the file within 12000 bytes.`,
    );
  if (bytes.length > 12_000) throw invalid();
  let steps: unknown;
  try {
    steps = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(steps) || steps.length < 2) throw invalid();
  let total = 0,
    marked = 0,
    active = false;
  for (const step of steps) {
    if (
      !step ||
      !Number.isSafeInteger(step.frames) ||
      step.frames < 1 ||
      step.frames > 600 ||
      !Array.isArray(step.buttons) ||
      step.buttons.length !== new Set(step.buttons).size ||
      !step.buttons.every((button: unknown) => typeof button === "string" && buttonNames.has(button))
    )
      throw invalid();
    if (step.capture !== undefined && typeof step.capture !== "boolean") throw invalid();
    if (step.capture && ++marked > 4) throw Error("Choose at most four replay steps to capture as evidence.");
    total += step.frames;
    active ||= Boolean(step.buttons.length);
  }
  if (total > 4800 || !active) throw invalid();
  return steps.map(({ buttons, frames, capture }) => ({ buttons, frames, ...(capture && { capture: true }) }));
}

type GameReplay = { path: string; steps: Step[] };

export function gameSourceEvidence(archive: Buffer) {
  let readme = "",
    gbStudio = false,
    replay: Step[] | undefined;
  const text = new Set<string>(),
    scenes: string[] = [];
  let characters = 0,
    replayBytes = 0;
  const alternates = new Map<string, GameReplay>();
  function recording(path: string, bytes: Buffer) {
    replayBytes += bytes.length;
    if (replayBytes > 12_000) throw Error("Keep all game replay JSON files within 12000 bytes combined.");
    return readGameReplay(bytes, path);
  }
  function add(value: string) {
    const s = value.trim();
    if (!s || text.has(s)) return;
    characters += s.length;
    if (characters > 32000)
      throw Error("The authored text exceeds the cartridge review limit of 32,000 characters.");
    text.add(s);
  }
  function dialogue(data: unknown, depth = 0): void {
    if (!data || typeof data !== "object") return;
    if (depth > 80) throw Error("Scene data exceeds review depth.");
    const o = data as Record<string, unknown>;
    if (o._resourceType === "scene" && typeof o.name === "string") {
      scenes.push(o.name);
      add(o.name);
    }
    for (const [key, value] of Object.entries(o)) {
      if (["text", "trueText", "falseText", "label"].includes(key) || /^option[0-9]+$/.test(key)) {
        if (typeof value === "string") add(value);
        else if (Array.isArray(value)) for (const t of value) if (typeof t === "string") add(t);
      }
      dialogue(value, depth + 1);
    }
  }
  const entries = checkpointSources(archive, (path, bytes) => {
    if (!path.startsWith("game/")) throw Error("Retain every editable source under game/.");
    if (/^game\/[^/]+\.gbsproj$/i.test(path)) gbStudio = true;
    if (path === "game/README.md") {
      if (bytes.length > 12000) throw Error("Keep game/README.md under 12,000 bytes.");
      readme = bytes.toString("utf8").trim();
    } else if (path === "game/playtest.json") {
      replay = recording(path, bytes);
    } else if (
      (path.startsWith("game/playtests/") || path.startsWith("game/playtest-")) &&
      path.toLowerCase().endsWith(".json")
    ) {
      // Early game projects wrote the same traces beside the primary recording.
      const name = /^game\/(?:playtests\/|playtest-)([a-z0-9][a-z0-9_-]{0,47})\.json$/.exec(path)?.[1];
      if (!name)
        throw Error("Use game/playtests/<name>.json for alternate routes, with a short lowercase filename.");
      const steps = recording(path, bytes);
      const previous = alternates.get(name);
      if (previous && JSON.stringify(previous.steps) !== JSON.stringify(steps))
        throw Error("Conflicting game recordings named " + name + ". Keep one per route.");
      if (!previous || path.startsWith("game/playtests/")) alternates.set(name, { path, steps });
      if (alternates.size > 4) throw Error("Choose at most four alternate game recordings in game/playtests/.");
    } else if (/\.(?:gbsres|gbsproj)$/i.test(path)) {
      dialogue(JSON.parse(bytes.toString("utf8")));
    } else if (/\.(?:c|h|s|asm|inc|gbvm)$/i.test(path)) {
      // Scan dialogue and menus kept in C or assembly string literals. Captured
      // frames independently cover graphical text and the actual played route.
      for (const match of bytes.toString("utf8").matchAll(/"((?:[^"\\\n]|\\.){1,16000})"/g)) add(match[1]);
    }
  });
  if (!readme || !replay)
    throw Error(
      "Include game/README.md with controls and credits, and game/playtest.json with gameplay inputs.",
    );
  const recordings = [
    { path: "game/playtest.json", steps: replay },
    ...Array.from(alternates.keys())
      .sort()
      .map((name) => alternates.get(name)!),
  ];
  const totalFrames = recordings.reduce(
    (total, r) => total + r.steps.reduce((n, step) => n + step.frames, 0),
    0,
  );
  if (totalFrames > 4800) throw Error("Keep all game recordings within 4800 frames combined.");
  return {
    steps: replay,
    recordings,
    readme,
    gbStudio,
    fileCount: entries.length,
    scenes,
    authoredText: [...text].join("\n"),
  };
}

type ReplayReceipt = {
  sha256: string;
  traceHash: string;
  frames: number;
  firstResponseFrame: number;
  samples: { frame: number; buttons: string[] }[];
  audio: {
    sha256: string;
    sampleRate: number;
    framesPerBuffer: number;
    buffers: number;
    varyingBuffers: number;
  };
};
type PlayedRoute = { route: GameReplay; receipt: ReplayReceipt; pixels: Buffer };

export async function gameReplayReview(played: PlayedRoute[]) {
  const frames: Buffer[] = [],
    recordings = [];
  // Preserve the ordinary single-replay layout. With alternates, each row
  // contains a single cold start, with up to two rows per review attachment.
  const sheets = played.length > 1,
    gutter = 4;
  const width = sheets ? 320 : 480,
    height = sheets ? 288 : 432;
  let primaryEnd: Buffer | undefined;
  let tiles: { input: Buffer; left: number; top: number }[] = [];
  for (const [index, { route, receipt, pixels }] of played.entries()) {
    const image = frames.length + 1,
      row = index % 2;
    for (let i = 0; i < receipt.samples.length; i++) {
      const raw = pixels.subarray(i * frameSize, (i + 1) * frameSize);
      const screen = sharp(raw, { raw: { width: 160, height: 144, channels: 4 } }).resize(width, height, {
        kernel: "nearest",
      });
      if (index === 0 && i === receipt.samples.length - 1) primaryEnd = await screen.clone().png().toBuffer();
      if (sheets)
        tiles.push({
          input: await screen.png().toBuffer(),
          left: i * (width + gutter),
          top: row * (height + gutter),
        });
      else frames.push(await screen.jpeg({ quality: 96, chromaSubsampling: "4:4:4" }).toBuffer());
    }
    recordings.push({
      path: route.path,
      recordedInputs: route.steps,
      inputStepCount: route.steps.length,
      totalFrames: receipt.frames,
      firstInputResponseFrame: receipt.firstResponseFrame,
      measuredAudio: receipt.audio,
      traceHash: receipt.traceHash,
      sampledFrames: receipt.samples.map((sample, i) => ({
        ...sample,
        image: sheets ? image : image + i,
        ...(sheets && { row: row + 1, column: i + 1 }),
      })),
    });
    if (sheets && (row === 1 || index === played.length - 1)) {
      const sheetWidth = Math.max(...tiles.map((tile) => tile.left)) + width;
      frames.push(
        await sharp({
          create: {
            width: sheetWidth,
            height: (row + 1) * height + row * gutter,
            channels: 3,
            background: "#28313b",
          },
        })
          .composite(tiles)
          .jpeg({ quality: 96, chromaSubsampling: "4:4:4" })
          .toBuffer(),
      );
      tiles = [];
    }
  }
  if (!primaryEnd) throw Error("Missing primary game recording.");
  return { frames, recordings, preview: await privatePreview(primaryEnd, "image") };
}

export async function verifyGame(session: string, submitted: Buffer, snapshot: Buffer) {
  const source = gameSourceEvidence(snapshot);
  const submittedHash = inspectGameRom(submitted).sha256;
  await prepareGameStudio(session);
  // This separate harness:none session has no credentials or egress. The build
  // is untrusted; a different user runs the pinned emulator on its output.
  const name = "game-review-" + randomUUID(),
    dir = "/workspace/" + name;
  const make = await sandboxExec(session, ["mkdir", "-m", "755", dir]);
  if (make.code) throw Error("Could not create the game verification directory.");
  try {
    const trusted = [
      ["workspace/rebuild-game.py", "rebuild.py"],
      ["workspace/game-replay.cjs", "replay.cjs"],
      ["public/game-boy/binjgb.js", "binjgb.js"],
      ["public/game-boy/binjgb.wasm", "binjgb.wasm"],
    ];
    await Promise.all(
      trusted.map(async ([path, file]) => uploadFile(session, name + "/" + file, await readFile(path))),
    );
    await uploadFile(session, name + "/source.zip", snapshot);
    const rebuilt = await sandboxExec(
      session,
      ["python3", "-I", dir + "/rebuild.py", dir + "/source.zip", dir + "/release.gbc"],
      1600,
      135,
    );
    if (rebuilt.code)
      throw Error(
        "The captured sources could not rebuild in a fresh computer. " +
          (rebuilt.code === 2
            ? rebuilt.stdout.trim().slice(-1100)
            : "Check that every build input is under game/."),
      );
    const bytes = await downloadFile(session, name + "/release.gbc", 4 * 1024 * 1024);
    const header = inspectGameRom(bytes);
    // FD 3 gives the nonprivileged player a single trusted output file. Other
    // verifier inputs and the canonical release remain root-owned.
    const submittedMatchesRebuild = submittedHash === header.sha256;
    if (!submittedMatchesRebuild && !source.gbStudio)
      throw Error(
        "The submitted GBDK cartridge differs from the clean build. Rebuild and submit the current complete sources.",
      );
    if (!submittedMatchesRebuild) await uploadFile(session, name + "/candidate.gbc", submitted);
    async function replay(
      file: string,
      output: string,
      digest: string,
      routeFile: string,
      route: GameReplay,
    ): Promise<PlayedRoute> {
      const run = await sandboxExec(
        session,
        [
          "sh",
          "-ec",
          'cd "$1"; chmod a+r replay.cjs binjgb.js binjgb.wasm "$2" "$4"; exec 3>"$3"; ulimit -t 35; exec setpriv --reuid=65533 --regid=65533 --clear-groups --no-new-privs /workspace/game-studio/node replay.cjs "$1" "$2" "$4" -',
          "game-review",
          dir,
          file,
          output,
          routeFile,
        ],
        6000,
        45,
      );
      if (run.code)
        throw Error("Independent playtest failed for " + route.path + ". " + run.stderr.slice(-500));
      const receipt = JSON.parse(run.stdout) as ReplayReceipt;
      if (
        receipt.sha256 !== digest ||
        !Array.isArray(receipt.samples) ||
        receipt.samples.length < 1 ||
        receipt.samples.length > 4 ||
        receipt.frames !== route.steps.reduce((sum, step) => sum + step.frames, 0)
      )
        throw Error("The playtest receipt does not match the cartridge and recording.");
      const pixels = await downloadFile(session, name + "/" + output, frameSize * 4);
      if (pixels.length !== receipt.samples.length * frameSize) throw Error("Incomplete game framebuffer.");
      return { route, receipt, pixels };
    }
    const played: PlayedRoute[] = [];
    for (const [index, route] of source.recordings.entries()) {
      const routeFile = "steps-" + index + ".json";
      await uploadFile(session, name + "/" + routeFile, Buffer.from(JSON.stringify(route.steps)));
      const verified = await replay(
        "release.gbc",
        "frames-" + index + ".rgba",
        header.sha256,
        routeFile,
        route,
      );
      if (!submittedMatchesRebuild) {
        // GB Studio may change the cartridge save signature in a clean build.
        const candidate = await replay(
          "candidate.gbc",
          "candidate-" + index + ".rgba",
          submittedHash,
          routeFile,
          route,
        );
        if (
          !candidate.pixels.equals(verified.pixels) ||
          candidate.receipt.traceHash !== verified.receipt.traceHash ||
          candidate.receipt.audio.sha256 !== verified.receipt.audio.sha256 ||
          candidate.receipt.firstResponseFrame !== verified.receipt.firstResponseFrame
        )
          throw Error(
            "The submitted cartridge plays differently from its clean build on " +
              route.path +
              ". Rebuild and submit the current sources.",
          );
      }
      played.push(verified);
    }
    const { frames, preview, recordings } = await gameReplayReview(played);
    const text = JSON.stringify({
      header,
      submittedMatchesRebuild,
      sourceFiles: source.fileCount,
      scenes: source.scenes,
      authoredText: source.authoredText,
      instructions: source.readme,
      recordings,
    });
    return { bytes, frames, preview, text };
  } finally {
    await sandboxExec(session, ["rm", "-rf", "--", dir], 200, 10).catch(() => undefined);
  }
}
