// End-to-end rebuild in disposable, no-agent DigitalOcean Harness computers.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { evaluate } from "./evaluation";

const maximumComputers = 2;
await evaluate("check-game-studio", () => ({
  plan: {
    service: "harness-runtime",
    maximumComputers,
    maximumInferenceRequests: 0,
    builds: 3,
    source: "Bundled workshop starter",
    egress: "closed",
    agent: "none",
    prerequisites: "Run pnpm run bundles before the live check.",
  },
  run: verifyStudio,
}));

async function verifyStudio() {
  // Catch missing or changed inputs before allocating the first computer.
  const { verifyGameFiles } = await import("./build-game-packages.mjs");
  const { bundlesInstalled } = await import("../lib/installation");
  if (!bundlesInstalled()) {
    console.error("Missing computer bundles. Run pnpm run bundles first.");
    process.exitCode = 1;
    return;
  }
  await verifyGameFiles();
  const { archives } = JSON.parse(await readFile("workspace/bundles/inputs.json", "utf8"));
  const packages = JSON.parse(await readFile("workspace/game-studio/upstream.json", "utf8"));
  for (const arch of ["x86_64", "aarch64"]) {
    const zip = await readFile("workspace/bundles/" + arch + ".zip");
    assert.equal(createHash("sha256").update(zip).digest("hex"), archives[arch]);
  }
  for (const name of Object.keys(packages)) {
    const bytes = await readFile("workspace/bundles/game-studio/" + name);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), packages[name].sha256);
  }
  const { prepareGameStudio } = await import("../lib/game-studio");
  const { captureCheckpoint, checkpointSources, restoreCheckpoint } = await import("../lib/project-checkpoint");
  const { downloadFile, openSandbox, prepareSandbox, removeSandbox, sandboxExec } =
    await import("../lib/workspace-sandbox");
  const config = process.env.SAMMY_WORKSPACE_CONFIG_ID!;
  let computers = 0;
  async function onFreshComputer<T>(work: (id: string) => Promise<T>): Promise<T> {
    assert.ok(++computers <= maximumComputers);
    const key = randomUUID();
    console.log(JSON.stringify({ computer: computers, sessionName: "files-" + key }));
    try {
      const id = await openSandbox(key, config);
      await prepareSandbox(id);
      await prepareGameStudio(id);
      return await work(id);
    } finally {
      try {
        await removeSandbox(key, config);
      } catch {
        console.error("Check for a running Harness session named files-" + key + " and remove it.");
        throw new Error("Computer cleanup failed.");
      }
    }
  }

  async function run(id: string, args: string[], seconds = 30) {
    const result = await sandboxExec(
      id,
      ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "--no-new-privs", ...args],
      3000,
      seconds,
    );
    if (result.code) throw new Error(result.stderr + "\n" + result.stdout.slice(-500));
    return result.stdout;
  }

  const files = "/workspace/files";
  const sdk = "/workspace/game-studio";
  const game = files + "/game";
  function inGame(id: string, lines: string[], ...args: string[]) {
    const script = ["import hashlib,json,pathlib,sys", "game=pathlib.Path(sys.argv[1])", ...lines].join("\n");
    return run(id, ["python3", "-I", "-c", script, game, ...args]);
  }
  const replay = [
    { buttons: [], frames: 190 },
    { buttons: ["right"], frames: 24 },
    { buttons: ["left"], frames: 12 },
  ];
  async function buildAndPlay(id: string) {
    await run(id, ["python3", "-I", sdk + "/build.py", game, files + "/check.gbc"], 190);
    const receipt = JSON.parse(
      await run(
        id,
        [
          "python3",
          "-I",
          sdk + "/playtest.py",
          files + "/check.gbc",
          files + "/game/playtest.json",
          files + "/check.png",
        ],
        55,
      ),
    );
    const rom = await downloadFile(id, "files/check.gbc", 4 * 1024 * 1024);
    assert.equal(rom[0x143], 0xc0);
    assert.equal(receipt.sha256, createHash("sha256").update(rom).digest("hex"));
    const frames = createHash("sha256")
      .update(await downloadFile(id, "files/check.png"))
      .digest("hex");
    return { frames, romBytes: rom.length, respondedAt: receipt.firstResponseFrame };
  }

  const original = await onFreshComputer(async (id) => {
    await run(id, ["python3", "-I", sdk + "/new-game.py", game, "Workshop check"]);
    await inGame(id, ["(game/'playtest.json').write_text(sys.argv[2])"], JSON.stringify(replay));
    const evidence = await buildAndPlay(id);
    // Exercise large checkpoint restoration (>64 entries) and verify each restored source.
    await inGame(id, [
      "for path in sorted(game.rglob('*')):",
      " if path.is_file():",
      "  digest=game/'checksums'/(str(path.relative_to(game))+'.sha256')",
      "  digest.parent.mkdir(parents=True,exist_ok=True)",
      "  digest.write_text(hashlib.sha256(path.read_bytes()).hexdigest())",
    ]);
    const snapshot = await captureCheckpoint(id, [], undefined, true);
    assert.equal(snapshot.status, "complete");
    const count = checkpointSources(snapshot.bytes).length;
    assert.ok(count > 64);
    return { evidence, snapshot: snapshot.bytes, count };
  });

  await onFreshComputer(async (id) => {
    await restoreCheckpoint(id, original.snapshot);
    await inGame(
      id,
      [
        "checks=game/'checksums'",
        "digests=list(checks.rglob('*.sha256'))",
        "assert len(digests)*2==int(sys.argv[2])",
        "for digest in digests:",
        " path=game/digest.relative_to(checks).with_suffix('')",
        " assert digest.read_text()==hashlib.sha256(path.read_bytes()).hexdigest()",
      ],
      String(original.count),
    );
    assert.deepEqual(await buildAndPlay(id), original.evidence);
    await inGame(id, [
      "p=game/'project/settings.gbsres'",
      "s=json.loads(p.read_bytes())",
      "assert s['startX']==9",
      "s['startX']=7",
      "p.write_text(json.dumps(s))",
    ]);
    const revised = await buildAndPlay(id);
    assert.notEqual(revised.frames, original.evidence.frames);
    console.log(JSON.stringify({ restoredFiles: original.count, original: original.evidence, revised }));
  });
}
